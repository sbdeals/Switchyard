// Two trusted machines. The parent authenticates the peer before handle() and
// owns the tunnel. No files, persistent credentials or user-supplied endpoints.
import { request } from "node:http";
import { parsePeerOptions, startPeer } from "../compute-peer.mjs";

const PROBE = "/models/status";
const CHAT = "/models/chat";
const READY = "/models/ready";
const COMPLETE = "/models/completions";
const JSON_TYPE = "application/json";
const fail = (status, message) => Object.assign(new Error(message), { status });
const unavailable = () => fail(503, "No approved model has a free slot and a listening server.");
const uncertain = () => fail(502, "The model did not return a usable answer. The prompt was not retried.");
const validText = (value, max) => typeof value === "string" && value.trim().length > 0 && Buffer.byteLength(value) <= max;
const prompt = (value) => validText(value, 16 * 1024);
const output = (value) => validText(value, 128 * 1024);
const only = (body, keys) => body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).every(k => keys.includes(k));
const eligible = (node) => node.online && node.busy < node.slots;
const offline = (id) => ({ id, model: null, online: false, slots: 0, busy: 0 });
const signalFor = (ms, ...signals) => AbortSignal.any([AbortSignal.timeout(ms), ...signals.filter(Boolean)]);

function approved(model) {
  // Reject explicit cloud aliases even if a local Ollama server would accept them.
  return typeof model === "string" && model.length <= 160 && !model.includes("..") &&
    /^\w[\w.-]*(?:\/\w[\w.-]*)?(?::[\w.-]+)?$/.test(model) && !/(^|[:/.-])cloud($|[:/.-])/i.test(model);
}

export async function readJson(stream, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of stream) {
    if ((size += chunk.length) > limit) throw fail(413, "Request too large.");
    chunks.push(chunk);
  }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw fail(400, "Expected a JSON object."); }
}

// Both sides enforce the same narrow, side-effect-free subset. The upstream
// always answers as one JSON document, even if the client requested SSE.
export function textCompletion(input, model) {
  const fields = ["model", "messages", "stream", "stream_options", "n", "temperature", "top_p", "max_tokens", "max_completion_tokens", "stop", "seed"];
  const invalid = () => { throw fail(400, "Expected a text-only chat for the enrolled model."); };
  if (!only(input, fields) || !model || input.model !== model || !Array.isArray(input.messages) ||
    input.messages.length < 1 || input.messages.length > 256) invalid();
  for (const item of input.messages) {
    if (!only(item, ["role", "content"]) || !["system", "developer", "user", "assistant"].includes(item.role)) invalid();
    const text = item.content;
    if (typeof text !== "string" && !(Array.isArray(text) && text.length && text.every(part =>
      only(part, ["type", "text"]) && part.type === "text" && typeof part.text === "string"))) invalid();
  }
  const { stream, stream_options, n, ...body } = input;
  if ((stream !== undefined && typeof stream !== "boolean") || (n !== undefined && n !== 1)) invalid();
  if (stream_options !== undefined && (!stream || !only(stream_options, ["include_usage"]) || typeof stream_options.include_usage !== "boolean")) invalid();
  if ("temperature" in body && !(Number.isFinite(body.temperature) && body.temperature >= 0 && body.temperature <= 2)) invalid();
  if ("top_p" in body && !(Number.isFinite(body.top_p) && body.top_p >= 0 && body.top_p <= 1)) invalid();
  if ("seed" in body && !Number.isSafeInteger(body.seed)) invalid();
  if ("stop" in body && typeof body.stop !== "string" && !(Array.isArray(body.stop) && body.stop.length <= 4 && body.stop.every(s => typeof s === "string"))) invalid();
  if ("max_tokens" in body && "max_completion_tokens" in body) invalid();
  if (!("max_tokens" in body || "max_completion_tokens" in body)) body.max_tokens = 2048;
  const limit = "max_tokens" in body ? body.max_tokens : body.max_completion_tokens;
  if (!Number.isInteger(limit) || limit < 1 || limit > 32768) invalid();
  return { ...body, stream: false };
}

function completion(text, reason, usage) {
  if (!output(text) || !["stop", "length", "content_filter"].includes(reason)) throw uncertain();
  const result = { text, finish_reason: reason };
  const counts = ["prompt_tokens", "completion_tokens", "total_tokens"];
  if (counts.every(k => Number.isSafeInteger(usage?.[k]) && usage[k] >= 0)) {
    result.usage = Object.fromEntries(counts.map(k => [k, usage[k]]));
  }
  return result;
}

// Talk directly to our worker, or GET the configured model's own listing
// without credentials. No proxy or redirect handling.
async function call(worker, path, signal, body) {
  const headers = worker.token ? { authorization: "Bearer " + worker.token } : {};
  if (body) headers["content-type"] = JSON_TYPE;
  const reply = await new Promise((resolve, reject) => {
    request({ hostname: "127.0.0.1", port: worker.port, path, method: body ? "POST" : "GET", headers, signal, agent: false }, resolve)
      .on("error", reject).end(body ? JSON.stringify(body) : undefined);
  });
  if (reply.statusCode !== 200 || reply.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== JSON_TYPE) {
    reply.destroy();
    throw uncertain();
  }
  return readJson(reply, path.startsWith("/v1/") ? 512 * 1024 : 4096);
}

async function stop(server) {
  const done = new Promise(resolve => server.close(resolve));
  server.closeAllConnections();
  await done;
}

export function createModels({ selfId, peerId, local, remote, owned=()=>true }) {
  if (!selfId || !peerId || selfId === peerId) throw new Error("Expected two distinct machine IDs.");
  const lifecycle = new AbortController();
  const { signal } = lifecycle;
  const args = local && ["--port", "0", "--model", local.model, "--model-port", String(local.port), "--slots", String(local.slots ?? 1)];
  if (local && !approved(local.model)) throw new Error("Expected an approved local model alias.");
  const config = args && parsePeerOptions(args);
  let here = config ? { ...offline(selfId), model: config.model, slots: config.slots } : offline(selfId);
  let there = offline(peerId);
  let checkedAt = null;
  let starting;
  let busy = 0;

  async function boot() {
    const { server, port, code } = await startPeer(args);
    try {
      if (port === config.modelPort) throw unavailable();
      const { token } = await call({ port }, "/pair", signalFor(3000, signal), { code });
      if (!token) throw unavailable();
      return { server, port, token };
    } catch (error) {
      await stop(server);
      throw error;
    }
  }

  function status() {
    const local = { ...here, online:here.online && owned(), busy };
    return { local, remote: { ...there }, checkedAt, selected: eligible(local) ? "local" : eligible(there) ? "remote" : null };
  }

  async function probeLocal() {
    if (!config || signal.aborted || !owned()) { here.online=false; return; }
    try {
      const worker = await (starting ??= boot().catch(error => { starting = undefined; throw error; }));
      const data = await call(worker, "/status", signalFor(2000, signal));
      here.online = !signal.aborted && data.model === config.model && data.modelListening === true;
    } catch { here.online = false; }
  }

  async function fromPeer(path, options, max) {
    const reply = await remote(path, { ...options, redirect: "error" });
    if (reply.status !== 200 || reply.redirected || reply.headers.get("content-type")?.split(";")[0] !== JSON_TYPE) {
      await reply.body?.cancel();
      if (reply.status === 423) throw fail(423, "Sharing is paused.");
      throw uncertain();
    }
    return readJson(reply.body, max);
  }

  async function probeRemote(strict = false, caller) {
    try {
      const node = await fromPeer(strict ? READY : PROBE, { method: "GET", signal: signalFor(3000, signal, caller) }, 4096);
      const { id, model, online, slots, busy } = node;
      if (signal.aborted || id !== peerId || !approved(model) || typeof online !== "boolean" ||
        !Number.isInteger(slots) || slots < 1 || slots > 32 || !Number.isInteger(busy) || busy < 0 || busy > slots) throw unavailable();
      there = { id, model, online, slots, busy };
    } catch (error) {
      there = offline(peerId);
      if (strict && error?.status === 423) throw error;
    }
    return there;
  }

  // The worker checks its model port by TCP connect only. Neither probe sends a prompt.
  async function tick() {
    if (!signal.aborted) {
      await Promise.all([probeLocal(), probeRemote()]);
      checkedAt = Date.now();
    }
    return status();
  }

  // A listening socket alone is insufficient for automatic fallback. Require
  // the operator's exact alias in the actual model server's current listing.
  async function ready(target, caller) {
    if (!config || signal.aborted || caller?.aborted) return false;
    if (target === "remote") {
      const node = await probeRemote(true, caller);
      return node.model === config.model && eligible(node);
    }
    await probeLocal();
    if (!eligible(status().local)) return false;
    try {
      const listing = await call({ port: config.modelPort }, "/v1/models", signalFor(2000, signal, caller));
      return Array.isArray(listing?.data) && listing.data.some(item => item?.id === config.model) && eligible(status().local);
    } catch { return false; }
  }

  async function runLocal(input, cancel) {
    if (signal.aborted || !eligible(status().local)) throw unavailable();
    busy++;
    try {
      const simple = typeof input === "string";
      const body = simple ? { model: config.model, stream: false, max_tokens: 2048, messages: [{ role: "user", content: input }] } : input;
      const result = await call(await starting, "/v1/chat/completions", cancel, body);
      const message = result?.choices?.[0]?.message;
      if (!output(message?.content) || message.tool_calls || message.function_call) throw uncertain();
      if (!simple && (result.choices.length !== 1 || (message.role && message.role !== "assistant") ||
        (result.model !== undefined && result.model !== config.model))) throw uncertain();
      const answer = simple ? { text: message.content } : completion(message.content, result.choices[0].finish_reason ?? "stop", result.usage);
      return { id: selfId, model: config.model, ...answer };
    } catch { throw uncertain(); }
    finally { busy--; }
  }

  // Only the opt-in inference endpoint can retry a fully buffered, text-only
  // completion. The interactive chat flow below retains its no-replay rule.
  async function complete(input, target, caller) {
    const body = textCompletion(input, config?.model);
    const cancel = signalFor(15 * 60_000, signal, caller);
    if (cancel.aborted) throw unavailable();
    if (target === "local") return runLocal(body, cancel);
    if (target !== "remote" || there.model !== body.model || !eligible(there)) throw unavailable();
    const result = await fromPeer(COMPLETE, {
      method: "POST", signal: cancel, headers: { "content-type": JSON_TYPE }, body: JSON.stringify(body),
    }, 1024 * 1024);
    if (result?.id !== peerId || result.model !== body.model || cancel.aborted) throw uncertain();
    return completion(result.text, result.finish_reason, result.usage);
  }

  async function chat(body, caller) {
    if (!only(body, ["text", "target"]) || !prompt(body.text) ||
      (body.target !== undefined && !["auto", "local", "remote"].includes(body.target))) {
      throw fail(400, "Send a text prompt up to 16 KiB and an optional target of auto, local or remote.");
    }
    const { text, target = "auto" } = body;
    const cancel = signalFor(15 * 60_000, signal, caller);
    if (cancel.aborted) throw unavailable();
    // Local work need not wait for a broken tunnel. Resolve the chosen destination
    // before dispatch and never retry a POST after an error or lost response.
    if (target !== "remote") await probeLocal();
    if (!cancel.aborted && (target === "remote" || (target === "auto" && !eligible(status().local)))) await probeRemote();
    checkedAt = Date.now();
    const use = target === "auto" ? status().selected : target;
    if (cancel.aborted || !use || !eligible(status()[use])) throw unavailable();
    if (use === "local") return { ...await runLocal(text, cancel), target: use };
    const { id, model } = there;
    try {
      const result = await fromPeer(CHAT, {
        method: "POST", signal: cancel, headers: { "content-type": JSON_TYPE }, body: JSON.stringify({ model, text }),
      }, 1024 * 1024);
      if (cancel.aborted || result?.id !== id || result.model !== model || !output(result.text)) throw uncertain();
      return { id, model, text: result.text, target: use };
    } catch { throw uncertain(); }
  }

  // An authenticated peer may query and use only this machine. Never proxy back.
  async function handle(req, res, path) {
    const send = (status, value) => {
      if (!res.destroyed) res.writeHead(status, { "content-type": JSON_TYPE, "cache-control": "no-store", "x-content-type-options": "nosniff" }).end(JSON.stringify(value));
    };
    if (["origin", "referer", "sec-fetch-site"].some(key => key in req.headers)) return send(403, { error: "Browser requests disabled." });
    if (path === PROBE && req.method === "GET") {
      await probeLocal();
      return send(200, status().local);
    }
    if (path === READY && req.method === "GET") {
      const online = await ready("local");
      return send(200, { ...status().local, online });
    }
    if (![CHAT, COMPLETE].includes(path) || req.method !== "POST") return send(404, { error: "Unknown model route." });
    if (req.headers["content-encoding"] || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"])) {
      return send(415, { error: "Expected UTF-8 JSON." });
    }
    const disconnect = new AbortController();
    res.once("close", () => disconnect.abort());
    try {
      const body = await readJson(req.iterator({ destroyOnReturn: false }), path === COMPLETE ? 512 * 1024 : 100 * 1024);
      if (path === COMPLETE) {
        const question = textCompletion(body, config?.model);
        if (!await ready("local", disconnect.signal)) throw unavailable();
        return send(200, await complete(question, "local", disconnect.signal));
      }
      if (!only(body, ["model", "text"]) || !prompt(body.text)) throw fail(400, "Expected a model and text.");
      if (!config || body.model !== config.model) throw unavailable();
      await probeLocal();
      const answer = await runLocal(body.text, signalFor(15 * 60_000, signal, disconnect.signal));
      send(200, answer);
    } catch (error) {
      if (!req.complete) res.setHeader("connection", "close");
      send(error.status ?? 502, { error: error.status ? error.message : "Model unavailable." });
    }
  }

  async function close() {
    lifecycle.abort();
    here.online = false;
    there = offline(peerId);
    const worker = await starting?.catch(() => null);
    if (worker) await stop(worker.server);
    starting = undefined;
  }

  return { status, tick, handle, chat, ready, complete, close };
}
