import http from "node:http";
import https from "node:https";

import { containsSwitchyardCredential } from "../../../dashboard/src/lib/credential-pattern.js";
import { UserError } from "./errors.js";

export type DashboardRoute = "/api/devices" | "/api/team" | "/api/ai/connections";
export const teamToken = /^sy_team_[A-Za-z0-9_-]{43}$/;

export function dashboardOrigin(raw: string): string {
  try {
    if (containsSwitchyardCredential(raw) || !/^https?:\/\/(?:[A-Za-z0-9.-]+|\[[\da-f:]+\])(?::\d{1,5})?\/?$/i.test(raw)) throw new Error();
    const url = new URL(raw);
    if (url.port === "0" || (url.protocol === "http:" && !loopback(url))) throw new Error();
    return url.origin;
  } catch {
    throw new UserError("Use a trusted HTTPS dashboard origin without a path, credentials, query or fragment. HTTP works on loopback only.");
  }
}

/** Bind a credential to one explicitly trusted destination. An ambient
 * credential must never be sent to a default port or redirected by a flag. */
export function credentialOrigin(raw?: string) {
  const configured = process.env.SWITCHYARD_DASHBOARD_URL;
  if (configured === undefined && raw === undefined) {
    throw new UserError("Set a trusted dashboard origin with --url or SWITCHYARD_DASHBOARD_URL.");
  }
  const origin = dashboardOrigin(configured ?? raw!);
  if (raw !== undefined && origin !== dashboardOrigin(raw)) {
    throw new UserError("The supplied --url conflicts with SWITCHYARD_DASHBOARD_URL.");
  }
  return origin;
}

function loopback(url: URL) {
  return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
}

export class HttpError extends UserError {
  constructor(readonly status: number) {
    super(status === 401 ? "Authentication failed. Check your credentials or invitation."
      : status === 403 ? "Access denied. Check your role, scope, approval and expiry."
      : status === 400 ? "The dashboard rejected the request. Check the supplied fields."
      : `Request failed (HTTP ${status}). Check the current state before retrying.`);
  }
}

/** A single direct request. Never use an ambient proxy, follow redirects,
 * forward cookies from the environment, or include upstream data in errors. */
export async function requestJson(url: URL, body: unknown, headers: Record<string, string>, signal: AbortSignal,
  maxBytes = 8 * 1024 * 1024): Promise<unknown> {
  let response: http.IncomingMessage | undefined;
  try {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const request = url.protocol === "https:" ? https.request : http.request;
    response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      request(url, {
        agent: false, signal, rejectUnauthorized: true,
        // Keep HTTP loopback local even if the machine has unexpected DNS settings.
        ...(url.hostname === "localhost" ? { lookup: (_host, _opts, cb) => cb(null, "127.0.0.1", 4), family: 4 } : {}),
        method: data ? "POST" : "GET",
        headers: { Accept: "application/json", ...headers,
          ...(data ? { "Content-Type": "application/json", "Content-Length": data.length } : {}) },
      }, resolve).once("error", reject).end(data);
    });
    if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
      throw new HttpError(response.statusCode ?? 0);
    }
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of response) {
      length += chunk.length;
      if (length > maxBytes) throw new Error();
      chunks.push(chunk);
    }
    const result: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    const serialized = JSON.stringify(result);
    for (const secret of [headers.Authorization?.slice(7), headers.Cookie?.split("=")[1]]) {
      if (secret && serialized.includes(secret)) throw new Error();
    }
    return result;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new UserError("Could not complete the request. Check your connection and the server response before retrying.");
  } finally {
    response?.destroy();
  }
}

function deviceTimeout(body: unknown) {
  // Relay requests wait up to 40 seconds for the worker's durable save.
  // Avoid reporting a timeout while the write is still in progress.
  return body && typeof body === "object" && "action" in body && body.action === "request" ? 55_000 : 20_000;
}

export function adminRequest(origin: string | undefined, path: DashboardRoute, body?: unknown, signal?: AbortSignal): Promise<unknown> {
  const base = credentialOrigin(origin);
  const token = process.env.SWITCHYARD_SESSION_COOKIE;
  if (!token || containsSwitchyardCredential(token) || !/^[A-Za-z0-9_-]{40,8192}$/.test(token)) {
    throw new UserError("Set SWITCHYARD_SESSION_COOKIE to the sealed value of your switchyard_session cookie.");
  }
  const timeout = AbortSignal.timeout(path === "/api/ai/connections" ? 150_000 : deviceTimeout(body));
  return requestJson(new URL(path, base), body, { Cookie: `switchyard_session=${token}`, Origin: base },
    signal ? AbortSignal.any([timeout, signal]) : timeout);
}

export function teamRequest(origin: string | undefined, body?: unknown, signal?: AbortSignal): Promise<unknown> {
  const token = process.env.SWITCHYARD_TEAM_TOKEN;
  if (!token || !teamToken.test(token)) throw new UserError("Set SWITCHYARD_TEAM_TOKEN to your project token.");
  const timeout = AbortSignal.timeout(deviceTimeout(body));
  return requestJson(new URL("/api/devices", credentialOrigin(origin)), body,
    { Authorization: `Bearer ${token}` }, signal ? AbortSignal.any([timeout, signal]) : timeout);
}
