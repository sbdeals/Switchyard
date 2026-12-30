// Run on the computer sharing capacity. Forward this loopback port through a
// trusted tunnel. No discovery, persistent credentials, or caller-supplied URLs.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { statfs } from "node:fs/promises";
import { createServer, request } from "node:http";
import { createConnection } from "node:net";
import { availableParallelism, freemem, totalmem } from "node:os";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const LOOPBACK = "127.0.0.1";
const CHAT = "/v1/chat/completions";
const PAIR_MS = 5 * 60_000;
const BODY_BYTES = 1024 * 1024; // Includes 50,000 signed int32s in decimal.

export function parsePeerOptions(args) {
  const { values } = parseArgs({ args, options: {
    port: { type: "string", default: "49321" },
    name: { type: "string", default: "Compute peer" },
    slots: { type: "string", default: "1" },
    "model-port": { type: "string" },
    model: { type: "string" },
  } });
  const number = (key, min, max) => {
    const value = values[key];
    if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) throw new Error(`Invalid --${key}`);
    return Number(value);
  };
  const port = number("port", 0, 65535);
  const name = values.name.trim();
  if (!name || name.length > 80 || /\p{Cc}/u.test(name)) throw new Error("Invalid --name");
  const model = values.model ?? null;
  if (!!model !== (values["model-port"] !== undefined) || model === "") throw new Error("Supply --model and --model-port together");
  // A local alias or organization/model ID. Never a URL or filesystem path.
  if (model && (model.length > 160 || model.includes("..") || !/^\w[\w.-]*(?:\/\w[\w.-]*)?(?::[\w.-]+)?$/.test(model))) {
    throw new Error("Invalid --model");
  }
  const modelPort = model ? number("model-port", 1, 65535) : null;
  if (port === modelPort) throw new Error("Use a separate --model-port");
  return { port, name, slots: number("slots", 1, 32), model, modelPort };
}

function matches(input, secret) {
  if (!secret || typeof input !== "string") return false;
  const provided = Buffer.from(input);
  return provided.length === secret.length && timingSafeEqual(provided, Buffer.from(secret));
}

function json(res, status, value) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(value));
}

class Failure extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const only = (value, keys) => object(value) && Object.keys(value).every((key) => keys.includes(key));

async function readJson(req, limit = BODY_BYTES) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"]) || req.headers["content-encoding"]) {
    throw new Failure(415, "Expected UTF-8 JSON");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if ((size += chunk.length) > limit) throw new Failure(413, "Request too large");
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    if (object(body)) return body;
  } catch { /* malformed body */ }
  throw new Failure(400, "Expected a JSON object");
}

// Text and client-side function calls only. In particular, no image/file
// inputs or server-specific overrides such as draft_model and adapter_path.
const CHAT_KEYS = [
  "model", "messages", "tools", "tool_choice", "parallel_tool_calls", "stream", "stream_options",
  "max_tokens", "max_completion_tokens", "reasoning_effort", "response_format", "stop", "temperature", "top_p", "seed",
];
const text = (s) => typeof s === "string";
const isFunction = (item) => item?.type === "function" && text(item.function?.name);
function message(item) {
  if (!only(item, ["role", "name", "content", "tool_call_id", "tool_calls", "reasoning_content"]) ||
      !["system", "developer", "user", "assistant", "tool"].includes(item.role)) return false;
  if (["name", "tool_call_id", "reasoning_content"].some((key) => key in item && !text(item[key]))) return false;
  if ("tool_calls" in item && !(item.role === "assistant" && Array.isArray(item.tool_calls) &&
    item.tool_calls.every((call) => isFunction(call) && only(call, ["id", "type", "function"]) &&
      only(call.function, ["name", "arguments"]) && text(call.id) && text(call.function.arguments)))) return false;
  return text(item.content) || (item.content == null && item.tool_calls?.length > 0) ||
    (Array.isArray(item.content) && item.content.every((part) => only(part, ["type", "text"]) && part.type === "text" && text(part.text)));
}

// Tool parameters and response formats can contain JSON Schema. Permit local
// references only, and bound nesting before reserializing for the model.
function localSchema(value, depth = 0) {
  if (depth > 48) return false;
  if (!value || typeof value !== "object") return true;
  return Object.entries(value).every(([key, field]) => {
    if (["$ref", "$dynamicRef", "$recursiveRef"].includes(key)) return text(field) && field.startsWith("#");
    return localSchema(field, depth + 1);
  });
}

function validateChat(body, model) {
  if (!only(body, CHAT_KEYS) || body.model !== model || !Array.isArray(body.messages) ||
      !body.messages.length || !body.messages.every(message)) return false;
  if ("tools" in body && !(Array.isArray(body.tools) && body.tools.every((tool) =>
    isFunction(tool) && only(tool, ["type", "function"]) && only(tool.function, ["name", "description", "parameters", "strict"]) &&
    localSchema(tool.function)))) return false;
  if ("tool_choice" in body && !["auto", "none", "required"].includes(body.tool_choice) &&
      !(isFunction(body.tool_choice) && only(body.tool_choice, ["type", "function"]) && only(body.tool_choice.function, ["name"]))) return false;
  if ("response_format" in body && !(only(body.response_format, ["type", "json_schema"]) &&
      ["text", "json_object", "json_schema"].includes(body.response_format.type) && localSchema(body.response_format))) return false;
  if ("stream_options" in body && !(only(body.stream_options, ["include_usage"]) && typeof body.stream_options.include_usage === "boolean")) return false;
  if (["stream", "parallel_tool_calls"].some((key) => key in body && typeof body[key] !== "boolean")) return false;
  if (["max_tokens", "max_completion_tokens"].some((key) => key in body &&
      (!Number.isInteger(body[key]) || body[key] < 1 || body[key] > 32768))) return false;
  if (["temperature", "top_p", "seed"].some((key) => key in body && !Number.isFinite(body[key]))) return false;
  if ("reasoning_effort" in body && !text(body.reasoning_effort)) return false;
  return !("stop" in body) || text(body.stop) || (Array.isArray(body.stop) && body.stop.every(text));
}

// Probe only the operator's fixed loopback port. No prompts or HTTP requests.
// A listener can still reject the model, so selection also tests a tool call.
function listening(port) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: LOOPBACK, port });
    const finish = (ready) => { socket.destroy(); resolve(ready); };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(500, () => finish(false));
  });
}

// A cold model server may still be starting. Only retry a refused TCP connect.
// Once connected, never replay a request, even if no answer makes it back.
async function openChat(payload, port, signal) {
  const until = performance.now() + 5000;
  const unavailable = new Failure(503, "Local model server unavailable. Check that it has started, then try again.");
  while (performance.now() < until) {
    signal.throwIfAborted();
    const reply = await new Promise((resolve, reject) => {
      let connected = false;
      const outgoing = request({
        hostname: LOOPBACK, port, method: "POST", path: CHAT, agent: false, signal,
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
      }, resolve);
      const timeout = setTimeout(() => outgoing.destroy(unavailable), until - performance.now());
      outgoing.once("socket", (socket) => socket.once("connect", () => {
        connected = true;
        clearTimeout(timeout);
        if (!outgoing.destroyed && !signal.aborted) outgoing.end(payload);
      }));
      outgoing.on("error", (error) => {
        clearTimeout(timeout);
        if (!connected && !signal.aborted && error.syscall === "connect" && error.code === "ECONNREFUSED") resolve(null);
        else reject(error);
      });
    });
    if (reply) return reply;
    await delay(Math.min(250, until - performance.now()), undefined, { signal });
  }
  throw unavailable;
}

async function chat(res, body, port, cancellation) {
  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(15 * 60_000)]);
  const reply = await openChat(JSON.stringify(body), port, signal);
  const type = reply.headers["content-type"]?.split(";")[0].trim().toLowerCase();
  if (reply.statusCode !== 200 || !["application/json", "text/event-stream"].includes(type)) {
    reply.destroy();
    throw new Failure(reply.statusCode === 429 ? 429 : 502, "Model unavailable");
  }
  res.writeHead(200, { "Content-Type": type });
  await pipeline(reply, res, { signal });
}

export async function startPeer(args, now = Date.now) {
  const { port, name, slots, model, modelPort } = parsePeerOptions(args);
  const jobs = new Set();
  let code = randomBytes(24).toString("base64url");
  let token = null;
  const expires = now() + PAIR_MS;

  async function handle(req, res) {
    if (["origin", "referer", "sec-fetch-site"].some((key) => key in req.headers)) throw new Failure(403, "Browser requests disabled");
    const route = `${req.method} ${req.url}`;
    if (route === "POST /pair") {
      const body = await readJson(req, 1024);
      if (!only(body, ["code"]) || now() >= expires || !matches(body.code, code)) throw new Failure(401, "Pairing unavailable");
      code = null;
      token = randomBytes(32).toString("base64url");
      return json(res, 200, { token, name });
    }
    if (!token || !matches(req.headers.authorization, `Bearer ${token}`)) throw new Failure(401, "Unauthorized");
    if (route === "POST /revoke") {
      token = null;
      for (const abort of jobs) abort();
      return json(res, 200, { revoked: true });
    }
    if (route === "GET /status") {
      const [disk, modelListening] = await Promise.all([statfs("."), modelPort ? listening(modelPort) : undefined]);
      return json(res, 200, {
        name, cpus: availableParallelism(), memoryBytes: totalmem(), freeBytes: freemem(),
        diskFreeBytes: disk.bavail * disk.bsize, slots, busy: jobs.size, model, modelListening,
      });
    }
    // Advertise only the operator's alias, even if the model host has others.
    if (model && route === "GET /v1/models") {
      return json(res, 200, { object: "list", data: [{ id: model, object: "model", owned_by: "switchyard" }] });
    }
    if (route !== "POST /sort" && !(model && route === `POST ${CHAT}`)) throw new Failure(404, "Unknown route");
    if (jobs.size >= slots) throw new Failure(429, "Peer busy");
    const controller = new AbortController();
    const abort = () => {
      if (res.writableFinished) return;
      controller.abort();
      res.destroy();
    };
    jobs.add(abort);
    res.once("close", abort);
    try {
      const body = await readJson(req);
      if (controller.signal.aborted) return;
      if (route === "POST /sort") {
        if (!only(body, ["values"]) || !Array.isArray(body.values) || body.values.length > 50_000 ||
          !body.values.every((v) => Number.isInteger(v) && v >= -2147483648 && v <= 2147483647)) {
          throw new Failure(400, "Expected at most 50000 signed 32-bit integers");
        }
        return json(res, 200, { values: Array.from(Int32Array.from(body.values).sort()) });
      }
      if (!validateChat(body, model)) throw new Failure(400, "Unsupported chat request");
      await chat(res, body, modelPort, controller.signal);
    } finally {
      jobs.delete(abort);
      res.off("close", abort);
    }
  }

  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    handle(req, res).catch((error) => {
      if (res.destroyed || res.headersSent) return res.destroy();
      if (!req.complete) res.setHeader("Connection", "close");
      const known = error instanceof Failure;
      json(res, known ? error.status : 502, { error: known ? error.message : "Peer job failed" });
    });
  });
  server.maxConnections = 64;
  server.listen(port, LOOPBACK);
  await once(server, "listening");
  return { server, code, port: server.address().port };
}

if (import.meta.main ?? (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  try {
    const { code, port } = await startPeer(process.argv.slice(2));
    console.log(JSON.stringify({ code, port }));
  } catch (error) {
    console.error(`Unable to start compute peer: ${error.message}`);
    process.exitCode = 1;
  }
}
