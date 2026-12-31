// Two trusted machines. The parent authenticates the peer before handle() and
// owns the tunnel. No files, persistent credentials or user-supplied endpoints.
import { request } from "node:http";
import { parsePeerOptions, startPeer } from "../compute-peer.mjs";

const PROBE = "/models/status";
const CHAT = "/models/chat";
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

async function readJson(stream, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of stream) {
    if ((size += chunk.length) > limit) throw fail(413, "Request too large.");
    chunks.push(chunk);
  }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw fail(400, "Expected a JSON object."); }
}

// Talk directly to our private, ephemeral worker. No proxy or redirect handling.
async function call(worker, path, signal, body) {
  const headers = worker.token ? { authorization: "Bearer " + worker.token } : {};
  if (body) headers["content-type"] = JSON_TYPE;
  const reply = await new Promise((resolve, reject) => {
    request({ hostname: "127.0.0.1", port: worker.port, path, method: body ? "POST" : "GET", headers, signal, agent: false }, resolve)
      .on("error", reject).end(body ? JSON.stringify(body) : undefined);
  });
  if (reply.statusCode !== 200 || reply.headers["content-type"] !== JSON_TYPE) {
    reply.destroy();
    throw uncertain();
  }
  return readJson(reply, path === "/v1/chat/completions" ? 512 * 1024 : 4096);
}

async function stop(server) {
  const done = new Promise(resolve => server.close(resolve));
  server.closeAllConnections();
  await done;
}

export function createModels({ selfId, peerId, local, remote }) {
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
    const local = { ...here, busy };
    return { local, remote: { ...there }, checkedAt, selected: eligible(local) ? "local" : eligible(there) ? "remote" : null };
  }

  async function probeLocal() {
    if (!config || signal.aborted) return;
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
      throw uncertain();
    }
    return readJson(reply.body, max);
  }

  async function probeRemote() {
    try {
      const node = await fromPeer(PROBE, { method: "GET", signal: signalFor(3000, signal) }, 4096);
      const { id, model, online, slots, busy } = node;
      if (signal.aborted || id !== peerId || !approved(model) || typeof online !== "boolean" ||
        !Number.isInteger(slots) || slots < 1 || slots > 32 || !Number.isInteger(busy) || busy < 0 || busy > slots) throw unavailable();
      there = { id, model, online, slots, busy };
    } catch { there = offline(peerId); }
  }

  // The worker checks its model port by TCP connect only. Neither probe sends a prompt.
  async function tick() {
    if (!signal.aborted) {
      await Promise.all([probeLocal(), probeRemote()]);
      checkedAt = Date.now();
    }
    return status();
  }

  async function runLocal(text, cancel) {
    if (signal.aborted || !eligible(status().local)) throw unavailable();
    busy++;
    try {
      const result = await call(await starting, "/v1/chat/completions", cancel, {
        model: config.model, stream: false, max_tokens: 2048, messages: [{ role: "user", content: text }],
      });
      const message = result?.choices?.[0]?.message;
      if (!output(message?.content) || message.tool_calls) throw uncertain();
      return { id: selfId, model: config.model, text: message.content };
    } catch { throw uncertain(); }
    finally { busy--; }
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
    if (path !== CHAT || req.method !== "POST") return send(404, { error: "Unknown model route." });
    if (req.headers["content-encoding"] || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"])) {
      return send(415, { error: "Expected UTF-8 JSON." });
    }
    const disconnect = new AbortController();
    res.once("close", () => disconnect.abort());
    try {
      const body = await readJson(req.iterator({ destroyOnReturn: false }), 100 * 1024);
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

  return { status, tick, handle, chat, close };
}
