/** Loopback-only, stateless MCP. There is no owner path on this listener. */
import { isUtf8 } from "node:buffer";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isAbsolute } from "node:path";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

import { authenticate, grantAudience, readGrants } from "./grants.js";
import { localDocker } from "./docker.js";
import { readSelectorIndex } from "./dokploy.js";
import { TOOLS } from "./tools.js";
import { createInspectionServer } from "./server.js";

const port = Number(process.env.SWITCHYARD_MCP_PORT);
const file = process.env.SWITCHYARD_MCP_GRANTS_FILE ?? "";
const base = process.env.DOKPLOY_URL;
const email = process.env.DOKPLOY_EMAIL;
if (!isAbsolute(file) || !base || !email || !process.env.DOKPLOY_PASSWORD ||
    !Number.isInteger(port) || port < 1 || port > 65535) {
  process.stderr.write("Start the gateway with switchyard mcp gateway and a configured account.\n");
  process.exit(1);
}
const audience = grantAudience(base, email);
const host = "127.0.0.1:" + port;
const endpoint = "http://" + host + "/mcp";
const maxBytes = 64 * 1024;
let active = 0;

// Compact project trees can omit Docker names. Resolve those independently
// of all bearer requests, only while a local runtime grant exists. An expired
// index, failed refresh or new unindexed service disables Docker for delegates.
let inventory: Promise<Map<string, string> | undefined> | undefined;
let started = 0;
function refreshInventory() {
  try {
    localDocker();
    if (readGrants(file).grants.some(g => g.runtime && g.audience === audience && g.expiresAt > Date.now())) {
      if (!inventory || Date.now() - started >= 60_000) {
        started = Date.now();
        inventory = readSelectorIndex().catch(() => undefined);
      }
      return;
    }
  } catch { /* No valid local runtime grants. */ }
  inventory = undefined;
}

async function selectors() {
  const pending = inventory;
  if (!pending) return;
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 3_000); });
    const snapshot = await Promise.race([pending, timeout]);
    if (pending === inventory && Date.now() - started < 60_000) return snapshot;
  } finally {
    clearTimeout(timer);
  }
}

function deny(res: ServerResponse, status: number) {
  if (status === 401) res.setHeader("WWW-Authenticate", 'Bearer realm="switchyard"');
  if (status === 405) res.setHeader("Allow", "POST");
  res.writeHead(status, { Connection: "close" }).end();
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  // Stop before dispatch if the stdio bridge has timed out or the caller
  // disconnected during lookup. An already submitted write cannot be undone.
  const deadline = performance.now() + 50_000;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.url !== "/mcp") return deny(res, 404);
  if (req.method !== "POST") return deny(res, 405);
  // Only non-browser clients. Reject duplicate authority or credential fields
  // rather than relying on how an HTTP parser merges them.
  if (req.headers.host !== host || req.headersDistinct.host?.length !== 1 ||
      req.headers.origin !== undefined || req.headers.cookie !== undefined) return deny(res, 403);
  const token = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1];
  if (!token || req.headersDistinct.authorization?.length !== 1 ||
      !authenticate(file, audience, token)) return deny(res, 401);
  if (req.headers["content-encoding"]) return deny(res, 415);
  if (Number(req.headers["content-length"]) > maxBytes) return deny(res, 413);
  if (active >= 16) return deny(res, 429);
  active++;
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > maxBytes) return deny(res, 413);
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks);
    if (!isUtf8(body)) return deny(res, 400);
    let message;
    try { message = JSON.parse(body.toString("utf8")); } catch { return deny(res, 400); }
    // One JSON-RPC object per POST. Never let a batch bypass the work limit.
    if (!message || typeof message !== "object" || Array.isArray(message)) return deny(res, 400);
    const grant = authenticate(file, audience, token);
    if (!grant) return deny(res, 401);
    const { projectId, environmentId, role, expiresAt } = grant;
    const stillAllowed = () => {
      if (res.destroyed || res.socket?.destroyed || performance.now() >= deadline) return false;
      const current = authenticate(file, audience, token);
      return current?.id === grant.id && current.role === role && current.runtime === grant.runtime &&
        current.projectId === projectId && current.environmentId === environmentId;
    };
    const server = createInspectionServer({
      scope: { projectId, environmentId, runtime: grant.runtime === true, selectors }, role, expiresAt, stillAllowed,
    });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined, enableJsonResponse: true,
    });
    try {
      // Copy only protocol headers. Owner credentials and agent bearer tokens
      // must never cross into one another's request context.
      const headers = new Headers();
      for (const name of ["accept", "content-type", "mcp-protocol-version"]) {
        const value = req.headers[name];
        if (typeof value === "string") headers.set(name, value);
      }
      await server.connect(transport);
      const response = await transport.handleRequest(new Request(endpoint, { method: "POST", headers }), {
        parsedBody: message,
      });
      const reply = await response.text();
      if (message.method === "tools/call") {
        const result = response.ok && reply ? JSON.parse(reply) : null;
        // Record who used the gateway, without printing raw arguments, results or headers.
        process.stderr.write(JSON.stringify({
          at: new Date().toISOString(), grantId: grant.id, role,
          tool: TOOLS.find((t) => t.name === message.params?.name)?.name ?? "unknown",
          ok: !!result?.result && !result.result.isError,
        }) + "\n");
      }
      if (performance.now() >= deadline) return deny(res, 504);
      if (!stillAllowed()) return deny(res, 401);
      res.writeHead(response.status, { "Content-Type": "application/json" }).end(reply);
    } finally {
      await server.close();
    }
  } finally {
    active--;
  }
}

const gateway = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
  void handle(req, res).catch(() => {
    if (!res.headersSent) deny(res, 500);
    else res.destroy();
  });
});
gateway.maxConnections = 64;
gateway.on("error", () => {
  process.stderr.write("Cannot listen on the Switchyard gateway port. Check --port and retry.\n");
  process.exit(1);
});
gateway.listen(port, "127.0.0.1", () => {
  refreshInventory();
  setInterval(refreshInventory, 2_000).unref();
  process.stderr.write("[switchyard-mcp] ready at " + endpoint + "\n");
});
