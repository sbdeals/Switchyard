// A local application's text-only OpenAI endpoint. Pins one explicitly
// enrolled model and one pairing. The model worker never receives this key.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { json, same } from "./core.mjs";
import { readJson, textCompletion } from "./models.mjs";

const host = "127.0.0.1";
const destination = "x-switchyard-computer";

function refuse(res, status, message) {
  if (res.destroyed || res.headersSent) return;
  const type = status === 401 ? "authentication_error" : status >= 500 ? "server_error" : "invalid_request_error";
  json(res, { error: { message, type, param: null, code: null } }, status);
}

function answer(res, model, request, { text, finish_reason, usage }) {
  const base = { id: "chatcmpl-" + randomUUID(), created: Math.floor(Date.now() / 1000), model };
  const message = { role: "assistant", content: text };
  if (!request.stream) return json(res, {
    ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason }], usage,
  });
  // Commit a stream only after the whole response has been validated.
  const event = (choices, counts) => "data: " + JSON.stringify({ ...base, object: "chat.completion.chunk", choices, usage: counts }) + "\n\n";
  const stream = event([{ index: 0, delta: message, finish_reason: null }])
    + event([{ index: 0, delta: {}, finish_reason }])
    + (request.stream_options?.include_usage && usage ? event([], usage) : "")
    + "data: [DONE]\n\n";
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store, no-transform" });
  res.end(stream);
}

export function createInference({ models, pair, link, model, preferred = "local", port, token }) {
  const { id, pin, epoch } = pair;
  const peerId = pair.device.id;
  const enrolled = models.status();
  if (!id || !pin || !epoch || !peerId || peerId !== enrolled.remote.id ||
    !model || enrolled.local.model !== model || !["local", "remote"].includes(preferred) ||
    !Number.isInteger(port) || port < 0 || port > 65535 || typeof token !== "string" || !/^[\w-]{43}$/.test(token)) {
    throw new Error("Invalid local inference configuration.");
  }
  const order = preferred === "local" ? ["local", "remote"] : ["remote", "local"];
  let listening = null, closing;
  const requests = new Set();
  function enabled() {
    if (!listening || closing) return false;
    const current = link.current();
    if (!current || current.epoch !== epoch || current.id !== id || current.pin !== pin || current.device.id !== peerId) return false;
    const view = link.status();
    return view.peer?.id === peerId && !view.paused && !view.peer.paused;
  }

  async function handle(req, res, signal) {
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    const local = [host, "localhost"].some(name => req.headers.host === name + ":" + listening);
    if (!local || req.socket.remoteAddress !== host || ["origin", "referer", "sec-fetch-site"].some(key => key in req.headers)) {
      return refuse(res, 403, "Local API clients only.");
    }
    if (!same(req.headers.authorization, "Bearer " + token)) {
      res.setHeader("www-authenticate", "Bearer");
      return refuse(res, 401, "A valid local inference key is required.");
    }
    const listing = req.method === "GET" && req.url === "/v1/models";
    if (!listing && !(req.method === "POST" && req.url === "/v1/chat/completions")) return refuse(res, 404, "Unknown inference route.");
    const blocked = () => signal.aborted || !enabled();
    const paused = () => refuse(res, 423, "Sharing is paused or this pairing has changed.");
    if (blocked()) return paused();
    let input, body;
    if (!listing) {
      if (req.headers["content-encoding"] || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"])) {
        return refuse(res, 415, "Expected UTF-8 JSON.");
      }
      try {
        input = await readJson(req.iterator({ destroyOnReturn: false }), 256 * 1024);
        body = textCompletion(input, model);
      } catch (error) {
        if (!req.complete) res.setHeader("connection", "close");
        if (error.status === 413) return refuse(res, 413, "Chat requests are limited to 256 KiB.");
        return refuse(res, 400, "Send text messages for the enrolled model without tools or attachments.");
      }
    }
    for (const target of order) {
      if (blocked()) return paused();
      let result;
      try {
        if (!await models.ready(target, signal)) continue;
        if (blocked()) return paused();
        if (!listing) result = await models.complete(body, target, signal);
      } catch (error) {
        if (error?.status === 423 || blocked()) return paused();
        // Nothing has reached the caller. Only pure text inference may fall back.
        continue;
      }
      if (blocked()) return paused();
      res.setHeader(destination, target);
      if (listing) return json(res, { object: "list", data: [{ id: model, object: "model", created: 0, owned_by: "switchyard" }] });
      return answer(res, model, input, result);
    }
    if (blocked()) return paused();
    if (listing) return json(res, { object: "list", data: [] });
    return refuse(res, 503, "The enrolled model is unavailable on both computers.");
  }

  const server = createServer({ requestTimeout: 30000, headersTimeout: 10000 }, (req, res) => {
    const abort = new AbortController();
    requests.add(abort);
    res.once("close", () => { requests.delete(abort); abort.abort(); });
    handle(req, res, abort.signal).catch(() => refuse(res, 500, "Inference failed."));
  });
  server.maxConnections = 64;
  server.listen({ host, port });
  const ready = once(server, "listening").then(() => (listening = server.address().port));
  const interrupt = () => { for (const request of requests) request.abort(); };
  const status = () => ({ port: listening, model, preferred, enabled: enabled() });
  function close() {
    return closing ??= (async () => {
      interrupt();
      await ready.catch(() => {});
      if (!listening) return;
      listening = null;
      const stopped = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await stopped;
    })();
  }
  return { ready, status, interrupt, close };
}
