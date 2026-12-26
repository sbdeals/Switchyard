import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer as httpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { auditCsv, auditJson } from "./audit.js";
import { explain } from "./explain.js";
import { IngestError } from "./ingest.js";
import { checkFields, RequestError, State } from "./state.js";

interface Options {
  dataDir: string;
  publicOrigin?: string;
  password?: string;
}

function asset(file: string, type: string) {
  return { type, data: readFileSync(new URL(`../public/${file}`, import.meta.url)) };
}

// Never join user-supplied paths to the filesystem.
const assets = new Map([
  ["/", asset("index.html", "text/html")],
  ["/app.js", asset("app.js", "text/javascript")],
  ["/app.css", asset("app.css", "text/css")],
]);

function send(res: ServerResponse, type: string, data: string | Buffer) {
  res.setHeader("Content-Type", type + "; charset=utf-8");
  res.end(data);
}

function json(res: ServerResponse, data: unknown) {
  send(res, "application/json", JSON.stringify(data));
}

const digest = (text: string) => createHash("sha256").update(text).digest();
const loopback = (address?: string) =>
  address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";

function access({ publicOrigin, password }: Options) {
  if (password && (password.trim().length < 16 || /[\r\n]/.test(password))) {
    throw new Error("Use at least 16 characters and no line breaks for BOT_PASSWORD.");
  }
  const credentials = password && digest("Basic " + Buffer.from(`operator:${password}`).toString("base64"));
  const configured = publicOrigin ? URL.parse(publicOrigin) : undefined;
  if (publicOrigin && (!credentials || configured?.protocol !== "https:" || configured.origin !== publicOrigin)) {
    throw new Error("PUBLIC_ORIGIN requires an exact HTTPS origin and BOT_PASSWORD.");
  }

  return (req: IncomingMessage) => {
    // Trust only the configured public host or the port we actually listen on.
    // Forwarded headers cannot expand the allowed hosts or substitute for Origin.
    const host = req.headers.host;
    const port = req.socket.localPort;
    const local = ["127.0.0.1", "localhost", "[::1]"].some(
      name => host === (port === 80 ? name : `${name}:${port}`),
    );
    const expected = configured?.origin ?? `http://${host}`;
    const site = req.headers["sec-fetch-site"];
    // A link from Switchyard can open the UI. Its follow-up data requests
    // must originate from the UI itself, as must all writes and downloads.
    const entry = req.method === "GET" && req.url === "/" && req.headers["sec-fetch-mode"] === "navigate" &&
      req.headers["sec-fetch-dest"] === "document";
    // Host alone is forgeable by other processes on a shared Docker network.
    if ((!credentials && !loopback(req.socket.remoteAddress)) ||
        req.headersDistinct.host?.length !== 1 || (configured ? host !== configured.host : !local) ||
        (!entry && site !== undefined && site !== "none" && site !== "same-origin") ||
        ((req.method === "POST" || req.headers.origin !== undefined) && req.headers.origin !== expected)) {
      throw new RequestError(403, "Untrusted host or origin.");
    }
    if (credentials && (req.headersDistinct.authorization?.length !== 1 ||
        !timingSafeEqual(credentials, digest(req.headers.authorization ?? "")))) {
      throw new RequestError(401, "Authentication required.");
    }
  };
}

// The envelope contains a flat object plus optional matching options. Ledger
// documents travel as strings so the ledger parser sees original numeric tokens
// and duplicate keys. Bound the object count before a large import is parsed.
function parseEnvelope(text: string) {
  let members = 0, depth = 0, quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted && c === "\\") i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted) {
      if (c === "[" || (c === "{" && ++depth > 2) || (c === ":" && ++members > 7)) return;
      if (c === "}") depth--;
    }
  }
  const input = JSON.parse(text);
  if (!input || typeof input !== "object") return;
  const options = input.options;
  const expected = Object.keys(input).length + (options && typeof options === "object" ? Object.keys(options).length : 0);
  if (expected === members) return input;
}

async function readBody(req: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  if (req.headersDistinct["content-type"]?.length !== 1 ||
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "") ||
      req.headers["content-encoding"]) {
    throw new RequestError(415, "Use uncompressed application/json.");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  if (Number(req.headers["content-length"]) > limit) throw new RequestError(413, "Request too large.");
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new RequestError(413, "Request too large.");
    chunks.push(chunk);
  }
  try {
    const input = parseEnvelope(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    if (input) return input;
  } catch {
    // Parser errors may contain sensitive excerpts.
  }
  throw new RequestError(400, "Expected a UTF-8 JSON object with unique keys. Send each ledger as CSV or JSON text.");
}

export function createServer(options: Options) {
  const authorize = access(options);
  const state = new State(options.dataDir);

  async function route(req: IncomingMessage, res: ServerResponse) {
    const path = req.url ?? "";
    if (req.method === "GET" && path === "/health") return json(res, { ok: true });
    authorize(req);
    if (req.method === "GET") {
      const file = assets.get(path);
      if (file) return send(res, file.type, file.data);
      if (path === "/api/state") return json(res, state.view());
      if (path === "/api/audit.csv" || path === "/api/audit.json") {
        const csv = path.endsWith(".csv");
        const report = state.report();
        const data = csv ? auditCsv(report) : auditJson(report);
        res.setHeader("Content-Disposition", `attachment; filename="audit.${csv ? "csv" : "json"}"`);
        return send(res, csv ? "text/csv" : "application/json", data);
      }
    }
    const item = /^\/api\/items\/([a-f0-9]{24})\/(action|explain)$/.exec(path);
    if (req.method !== "POST" || (!item && path !== "/api/import" && path !== "/api/sample")) {
      throw new RequestError(404, "Not found.");
    }
    // Allow JSON escaping overhead for three 2 MiB ledgers, with a much
    // smaller cap for review actions. parseLedger checks each decoded size.
    const body = await readBody(req, path === "/api/import" ? 13 * 1024 * 1024 : 16 * 1024);
    state.checkRevision(body.revision);
    if (!item) {
      state.replace(body, path === "/api/sample");
    } else if (item[2] === "explain") {
      checkFields(body, ["revision"]);
      const result = await explain(state.find(item[1]));
      state.checkRevision(body.revision);
      return json(res, result);
    } else {
      state.act(item[1], body);
    }
    return json(res, state.view());
  }

  return httpServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Content-Security-Policy",
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
      "img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    route(req, res).catch(error => {
      if (!req.complete) res.setHeader("Connection", "close");
      if (error instanceof RequestError || error instanceof IngestError) {
        res.statusCode = error instanceof RequestError ? error.status : 400;
        if (res.statusCode === 401) res.setHeader("WWW-Authenticate", 'Basic realm="Reconciliation Bot", charset="UTF-8"');
        json(res, { error: error.message });
      } else {
        res.statusCode = 500;
        json(res, { error: "Could not process the request. Check the data directory." });
      }
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { DATA_DIR, PUBLIC_ORIGIN, BOT_PASSWORD, HOST, PORT } = process.env;
  const host = !HOST || HOST === "localhost" ? "127.0.0.1" : HOST;
  if (!loopback(host) && !BOT_PASSWORD) {
    throw new Error("Set BOT_PASSWORD before binding to a non-loopback host.");
  }
  const port = Number(PORT || "8080");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT.");
  const server = createServer({ dataDir: DATA_DIR || "./data", publicOrigin: PUBLIC_ORIGIN, password: BOT_PASSWORD });
  server.listen(port, host, () => console.log(`Reconciliation Bot listening on ${host}:${port}`));
}
