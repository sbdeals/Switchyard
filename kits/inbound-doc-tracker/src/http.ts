import { createHmac, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { ZodError } from "zod";

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface Context {
  req: IncomingMessage;
  res: ServerResponse;
  query: URLSearchParams;
  params: Record<string, string>;
  body: unknown;
}

type Handler = (context: Context) => unknown;
interface Options {
  token: string;
  webhookSecret?: string;
  health: () => unknown;
  routes: Record<string, Handler | { limit: number; run: Handler }>;
}

// Plain POST handlers accept only an empty body or {}. A handler that needs
// data must declare its byte limit before the server starts reading.
export function jsonRoute(limit: number, run: Handler) {
  return { limit, run };
}

const MAX_TOKEN_BYTES = 4096;

function validToken(value: string) {
  return value.length > 0 && value.length <= MAX_TOKEN_BYTES && !/[^\x21-\x7e]/.test(value);
}

export function resolveToken(env: NodeJS.ProcessEnv): string {
  const token = env.API_TOKEN;
  if (!token || !validToken(token)) {
    throw new Error("Set API_TOKEN to a random, printable token without whitespace");
  }
  return token;
}

// Printable ASCII excludes NUL, so zero padding preserves exact equality.
// Always compare the full buffer, regardless of the configured token length.
function paddedToken(value: string) {
  const bytes = Buffer.alloc(MAX_TOKEN_BYTES);
  bytes.write(value);
  return bytes;
}

function authenticated(req: IncomingMessage, expected: Buffer) {
  const bearer = req.headersDistinct.authorization ?? [];
  const keys = req.headersDistinct["x-api-key"] ?? [];
  if (bearer.length + keys.length !== 1) return false;
  const value = keys[0] ?? bearer[0].match(/^Bearer ([\x21-\x7e]+)$/i)?.[1] ?? "";
  return validToken(value) && timingSafeEqual(paddedToken(value), expected);
}

async function readBody(req: IncomingMessage, limit: number) {
  const type = req.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
  if ((type && type !== "application/json" && type !== "text/plain") ||
      req.headers["content-encoding"] || (req.headersDistinct["content-type"]?.length ?? 0) > 1) {
    throw new HttpError(415, "Expected uncompressed JSON");
  }

  return readBytes(req, limit);
}

export async function readBytes(req: IncomingMessage, limit: number) {
  const tooLarge = () => new HttpError(413, "Request body too large");
  if (Number(req.headers["content-length"]) > limit) throw tooLarge();
  // Grow on demand. Neither a forged length nor many tiny chunks should
  // allocate an unbounded array of buffers.
  let data = Buffer.alloc(0);
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const size = bytes + chunk.length;
    if (size > limit) throw tooLarge();
    if (size > data.length) {
      const next = Buffer.allocUnsafe(Math.min(limit, Math.max(size, 4096, 2 * data.length)));
      data.copy(next, 0, 0, bytes);
      data = next;
    }
    chunk.copy(data, bytes);
    bytes = size;
  }
  return data.subarray(0, bytes);
}

// A byte cap alone still allows millions of JSON elements. Bound depth and
// structural tokens before allocating the object graph or invoking schemas.
export function parseJSON(body: Buffer): unknown {
  let depth = 0;
  let quoted = false;
  let remaining = 16_384;
  const invalid = () => new HttpError(400, "Expected a valid JSON body");
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (quoted && c === 92) i++; // escaped byte
    else if (c === 34) quoted = !quoted;
    else if (!quoted) {
      if (c === 123 || c === 91) {
        if (++depth > 32 || --remaining < 0) throw invalid();
      } else if (c === 125 || c === 93) {
        if (--depth < 0) throw invalid();
      } else if (c === 44 && --remaining < 0) throw invalid();
    }
  }
  try {
    const source = new TextDecoder("utf-8", { fatal: true }).decode(body);
    return JSON.parse(source, (key, value) => {
      if (key.length > 512 || key === "__proto__" || key === "constructor" || key === "prototype") throw invalid();
      return value;
    });
  } catch {
    throw invalid();
  }
}

const assets = new Map([
  ["/", ["index.html", "text/html"]],
  ["/style.css", ["style.css", "text/css"]],
  ["/app.js", ["app.js", "text/javascript"]],
]);

export function createHttpServer({ token, health, routes, webhookSecret }: Options) {
  const expected = paddedToken(resolveToken({ API_TOKEN: token }));
  if (webhookSecret && !webhookSecret.trim()) throw new Error("Invalid WEBHOOK_SECRET");
  let intakeBytes = 0;
  const handlers = Object.entries(routes).map(([key, handler]) => {
    const [method, path] = key.split(" ");
    const { run, limit } = typeof handler === "function" ? { run: handler, limit: undefined } : handler;
    return { method, parts: path.split("/"), run, limit };
  });
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 15_000 }, async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    let reserved = 0;
    try {
      // Match the same raw origin-form path for public routes, auth and dispatch.
      // Never normalize a second authority, backslash or dot segment into a route.
      const target = req.url ?? "";
      const pathname = target.split("?", 1)[0];
      const asset = assets.get(pathname);
      if (req.method === "GET" && asset) {
        const body = await readFile(new URL("../public/" + asset[0], import.meta.url));
        res.setHeader("Content-Type", asset[1] + "; charset=utf-8");
        return res.end(body);
      }
      if (req.method === "GET" && pathname === "/health") {
        await health();
        return res.end(JSON.stringify({ ok: true }));
      }
      if (!authenticated(req, expected)) {
        res.setHeader("WWW-Authenticate", "Bearer");
        throw new HttpError(401, "API token required");
      }

      const parts = pathname.split("/");
      const route = handlers.find(r => r.method === req.method && r.parts.length === parts.length &&
        r.parts.every((p, i) => p.startsWith(":") ? /^[\w-]{1,80}$/.test(parts[i]) : p === parts[i]));
      if (!route) throw new HttpError(404, "Route not found");
      const params: Record<string, string> = {};
      route.parts.forEach((p, i) => {
        if (p.startsWith(":")) params[p.slice(1)] = parts[i];
      });
      const query = new URLSearchParams(target.slice(pathname.length + 1));
      let body: unknown;
      if (req.method === "POST" || req.method === "PATCH") {
        const limit = route.limit ?? 1024;
        if ((req.headersDistinct["idempotency-key"]?.length ?? 0) > 1) {
          throw new HttpError(400, "Ambiguous idempotency key");
        }
        // Reserve space until persistence finishes. A slow database must not
        // allow arbitrarily many concurrent, decoded uploads to accumulate.
        const size = Number(req.headers["content-length"] ?? limit);
        if (size > limit) throw new HttpError(413, "Request body too large");
        if (intakeBytes + size > 32 * 1024 * 1024) throw new HttpError(503, "Intake busy");
        reserved = size;
        intakeBytes += reserved;
        const bytes = await readBody(req, limit);
        if (pathname === "/api/webhooks/email" && webhookSecret) {
          const headers = req.headersDistinct["x-webhook-signature"] ?? [];
          const signature = "sha256=" + createHmac("sha256", webhookSecret).update(bytes).digest("hex");
          const supplied = Buffer.from(headers[0] ?? "");
          if (headers.length !== 1 || supplied.length !== signature.length ||
              !timingSafeEqual(supplied, Buffer.from(signature))) {
            throw new HttpError(401, "Invalid webhook signature");
          }
        }
        if (route.limit !== undefined || bytes.length) body = parseJSON(bytes);
        if (route.limit === undefined && bytes.length &&
            (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length)) {
          throw new HttpError(400, "Expected an empty request");
        }
      }
      const result = await route.run({ req, res, params, query, body });
      res.end(JSON.stringify(result));
    } catch (error) {
      const failure = error instanceof HttpError ? error
        : error instanceof ZodError ? new HttpError(400, "Invalid input")
        : new HttpError(500, "Internal server error");
      if (failure.status === 500) console.error("Request failed");
      if (!req.complete || failure.status === 413) res.setHeader("Connection", "close");
      res.statusCode = failure.status;
      res.end(JSON.stringify({ error: failure.message }));
    } finally {
      intakeBytes -= reserved;
      req.resume();
    }
  });
  // Keep the parser's byte cap but never silently discard duplicate auth headers.
  server.maxHeadersCount = 0;
  return server;
}
