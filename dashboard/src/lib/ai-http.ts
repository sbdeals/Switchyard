import { lookup } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { isAiAddressAllowed, normalizeAiEndpoint } from "./ai-endpoint.ts";

// The Docker host shortcut must never route an automatic local probe or
// plain HTTP generation to the public internet via a DNS search suffix.
function localGateway(address: string) {
  if (/^f[cd][\da-f]{2}:/i.test(address) || address === "::1") return true;
  const [a, b = 0] = address.split(".").map(Number);
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

// Resolve at connect time using the OS (including Docker's /etc/hosts). Give
// the socket only checked addresses, preserving the original Host and TLS SNI.
const checkedLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { all: true }, (error, answers) => {
    if (error || !answers.length || answers.some(({ address }) =>
        !isAiAddressAllowed(address) || (hostname === "host.docker.internal" && !localGateway(address)))) {
      return callback(error ?? new Error("Disallowed AI endpoint"), "");
    }
    if (options.all) callback(null, answers);
    else callback(null, answers[0]!.address, answers[0]!.family);
  });
};

export class InvalidAiResponse extends Error {}

/** Shared by discovery and generation, including the CLI and MCP builds. */
export function requestAi(url: URL, options: {
  method: "GET" | "POST"; headers: Record<string, string>; signal: AbortSignal; body?: string;
}): Promise<IncomingMessage> {
  // IP literals bypass socket lookup. Validate them here as well as at input.
  normalizeAiEndpoint(url.origin);
  if (url.username || url.password || url.search || url.hash) throw new Error("Invalid AI URL");
  const { method, signal, body } = options;
  const headers = { ...options.headers, "Accept-Encoding": "identity" };
  // Never redirect, reuse a connection, or forward the dashboard's headers.
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers, lookup: checkedLookup, signal, agent: false, rejectUnauthorized: true }, resolve);
    req.on("error", reject);
    // An upgrade bypasses the normal response callback.
    req.once("upgrade", (_response, socket) => {
      socket.destroy();
      reject(new InvalidAiResponse());
    });
    req.end(body);
  });
}

/** Reject encoded content and count bytes even when Content-Length is absent. */
export async function readAiBody(response: IncomingMessage, maxBytes: number): Promise<string> {
  const encoding = response.headers["content-encoding"];
  if ((encoding && encoding !== "identity") || Number(response.headers["content-length"]) > maxBytes) {
    throw new InvalidAiResponse();
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > maxBytes) throw new InvalidAiResponse();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
