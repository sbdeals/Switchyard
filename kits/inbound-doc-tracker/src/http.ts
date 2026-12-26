import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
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
  json(maxBytes?: number): Promise<unknown>;
}

interface Options {
  token: string;
  health: () => unknown;
  routes: Record<string, (context: Context) => unknown>;
  webhookSecret?: string;
}

export function resolveToken(env: NodeJS.ProcessEnv): string {
  if (env.API_TOKEN?.trim()) return env.API_TOKEN.trim();
  if (env.NODE_ENV === "production") throw new Error("Set API_TOKEN in production");
  const token = randomBytes(32).toString("hex");
  console.log(`Temporary development API token: ${token}`);
  return token;
}

function matches(actual: string, expected: string) {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(actual), digest(expected));
}

async function readBody(req: IncomingMessage, limit: number, secret?: string) {
  const tooLarge = () => new HttpError(413, "Request body too large");
  if (Number(req.headers["content-length"]) > limit) throw tooLarge();
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > limit) throw tooLarge();
    chunks.push(chunk);
  }
  const data = Buffer.concat(chunks, bytes);
  if (secret) {
    const signature = "sha256=" + createHmac("sha256", secret).update(data).digest("hex");
    if (!matches(String(req.headers["x-webhook-signature"] ?? ""), signature)) {
      throw new HttpError(401, "Invalid webhook signature");
    }
  }
  return data;
}

const assets = new Map([
  ["/", ["index.html", "text/html"]],
  ["/style.css", ["style.css", "text/css"]],
  ["/app.js", ["app.js", "text/javascript"]],
]);

export function createHttpServer({ token, health, routes, webhookSecret }: Options) {
  if (!token.trim()) throw new Error("Missing API token");
  const handlers = Object.entries(routes).map(([key, run]) => {
    const [method, path] = key.split(" ");
    return { method, parts: path.split("/"), run };
  });
  return createServer({ requestTimeout: 30_000, headersTimeout: 15_000 }, async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    try {
      const { pathname, searchParams } = new URL(req.url ?? "/", "http://localhost");
      const asset = assets.get(pathname);
      if (req.method === "GET" && asset) {
        const body = await readFile(new URL(`../public/${asset[0]}`, import.meta.url));
        res.setHeader("Content-Type", asset[1] + "; charset=utf-8");
        return res.end(body);
      }
      if (req.method === "GET" && pathname === "/health") return res.end(JSON.stringify(await health()));
      const key = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1] ?? req.headers["x-api-key"];
      if (!matches(String(key ?? ""), token)) {
        res.setHeader("WWW-Authenticate", "Bearer");
        throw new HttpError(401, "API token required");
      }

      const parts = pathname.split("/");
      const route = handlers.find(r => r.method === req.method && r.parts.length === parts.length &&
        r.parts.every((p, i) => p.startsWith(":") ? !!parts[i] : p === parts[i]));
      if (!route) throw new HttpError(404, "Route not found");
      const params: Record<string, string> = {};
      route.parts.forEach((p, i) => {
        if (p.startsWith(":")) params[p.slice(1)] = parts[i];
      });
      const secret = pathname === "/api/webhooks/email" ? webhookSecret : undefined;
      const json = async (limit = 1024 * 1024): Promise<unknown> => {
        const body = await readBody(req, limit, secret);
        try {
          return JSON.parse(body.toString("utf8"));
        } catch {
          throw new HttpError(400, "Expected a JSON body");
        }
      };
      const result = await route.run({ req, res, params, query: searchParams, json });
      res.end(JSON.stringify(result));
    } catch (error) {
      const failure = error instanceof HttpError ? error
        : error instanceof ZodError ? new HttpError(400, "Invalid input at " + (error.issues[0]?.path.join(".") || "body"))
        : new HttpError(500, "Internal server error");
      if (failure.status === 500) console.error("Request failed", error instanceof Error ? error.name : "unknown");
      if (failure.status === 413) res.setHeader("Connection", "close");
      res.statusCode = failure.status;
      res.end(JSON.stringify({ error: failure.message }));
    } finally {
      req.resume();
    }
  });
}
