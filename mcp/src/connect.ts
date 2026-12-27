/** Token-only stdio adapter for the Switchyard gateway's stateless JSON mode.
 * Use the same loopback address for an SSH forward. Never follow redirects,
 * inherit an HTTP proxy, retry a mutation, or fall back to owner access. */
import { request, type IncomingMessage } from "node:http";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CancelledNotificationSchema, isJSONRPCErrorResponse, isJSONRPCResultResponse, SUPPORTED_PROTOCOL_VERSIONS,
  type JSONRPCMessage, type JSONRPCResponse, type RequestId,
} from "@modelcontextprotocol/sdk/types.js";
import { TOKEN_PATTERN } from "./grants.js";

const port = Number(/^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/mcp$/.exec(process.env.SWITCHYARD_MCP_URL ?? "")?.[1]);
const token = process.env.SWITCHYARD_MCP_TOKEN ?? "";
if (!port || port > 65535 || !TOKEN_PATTERN.test(token)) {
  process.stderr.write("Set SWITCHYARD_MCP_TOKEN and use http://127.0.0.1:<port>/mcp for the gateway.\n");
  process.exit(1);
}

const MAX_BODY = 64 * 1024;
const MAX_RESPONSE = 8 * 1024 * 1024;
const MAX_ACTIVE = 16;
const stdio = new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 2 * MAX_BODY });
const pending = new Map<RequestId | symbol, AbortController>();
const cancelled = Symbol("client cancellation");
let version: string | undefined;
let stopped = false;

async function forward(message: JSONRPCMessage, signal: AbortSignal): Promise<JSONRPCResponse | undefined> {
  // Only requests have a reply. Notifications and client responses get 202.
  const id = "method" in message && "id" in message ? message.id : undefined;
  const failure = (reason: string): JSONRPCResponse | undefined => id === undefined
    ? undefined : { jsonrpc: "2.0", id, error: { code: -32000, message: reason } };
  let response: IncomingMessage | undefined;
  try {
    if (pending.size > MAX_ACTIVE) return failure("Too many concurrent gateway requests.");
    const body = Buffer.from(JSON.stringify(message));
    if (body.length > MAX_BODY) return failure("Gateway request exceeds 64 KiB.");
    const initializing = "method" in message && message.method === "initialize";
    response = await new Promise<IncomingMessage>((resolve, reject) => {
      request({
        hostname: "127.0.0.1", port, path: "/mcp", method: "POST", agent: false, signal,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          "Content-Length": body.length,
          ...(!initializing && version ? { "MCP-Protocol-Version": version } : {}),
        },
      }, resolve).once("error", reject).end(body);
    });
    if (id === undefined) return;
    if (response.statusCode === 401 || response.statusCode === 403) {
      return failure("Gateway access denied. Check SWITCHYARD_MCP_TOKEN, expiry and revocation.");
    }
    if (response.statusCode === 429) return failure("The Switchyard gateway is busy. Try again later.");
    if (response.statusCode !== 200 || response.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
      return failure("Expected a JSON response from the Switchyard gateway.");
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > MAX_RESPONSE) return failure("Gateway response exceeds 8 MiB.");
      chunks.push(chunk);
    }
    const reply: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if ((!isJSONRPCResultResponse(reply) && !isJSONRPCErrorResponse(reply)) ||
        reply.id !== id || JSON.stringify(reply).includes(token)) return failure("Invalid gateway response.");
    if (initializing && "result" in reply) {
      const negotiated = reply.result.protocolVersion;
      if (typeof negotiated !== "string" || !SUPPORTED_PROTOCOL_VERSIONS.includes(negotiated)) {
        return failure("Unsupported gateway protocol version.");
      }
      version = negotiated;
    }
    return reply;
  } catch {
    // Errors, response headers and HTTP error bodies can contain credentials.
    return failure("Gateway request failed. Check the connection and verify service state before retrying.");
  } finally {
    response?.destroy();
  }
}

function stop() {
  stopped = true;
  for (const controller of pending.values()) controller.abort();
  process.stdin.destroy();
}

// Flush completed replies for one-shot pipes, but abort stalled requests when
// the agent disconnects. No timer keeps an idle bridge process alive.
process.stdin.once("end", () => setTimeout(stop, 1_000).unref());
process.stdout.once("error", stop);
stdio.onclose = stop;
stdio.onerror = () => {
  process.stderr.write("Invalid or oversized MCP input.\n");
  stop();
};
stdio.onmessage = async (message) => {
  if (stopped) return;
  // Each POST uses its own server. Cancel the matching connection here,
  // including at capacity, so the gateway can stop before a pending write.
  if ("method" in message && message.method === "notifications/cancelled" && !("id" in message)) {
    const id = CancelledNotificationSchema.safeParse(message).data?.params.requestId;
    if (id !== undefined) pending.get(id)?.abort(cancelled);
    return;
  }
  const key = "method" in message && message.method !== "initialize" && "id" in message
    ? message.id : Symbol();
  if (pending.has(key)) return stop(); // Reused IDs would make cancellation ambiguous.
  const controller = new AbortController();
  pending.set(key, controller);
  const timer = setTimeout(() => controller.abort(), 55_000).unref();
  try {
    const reply = await forward(message, controller.signal);
    if (reply && !stopped && controller.signal.reason !== cancelled) await stdio.send(reply);
  } catch {
    stop();
  } finally {
    clearTimeout(timer);
    pending.delete(key);
  }
};
void stdio.start().catch(stop);
