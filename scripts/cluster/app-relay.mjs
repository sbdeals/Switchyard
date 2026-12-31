// Only explicitly enrolled, interchangeable HTTP backends. The relay never
// discovers containers, accepts a destination URL, or opens a Docker socket.
import { once } from "node:events";
import { createServer, request } from "node:http";
import { bad, ensure, json, same } from "./core.mjs";

const host = "127.0.0.1";
const requestLimit = 2 * 1024 * 1024, replyLimit = 8 * 1024 * 1024;
const methods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const readable = method => method === "GET" || method === "HEAD";
const protectedWrite = (app, input) => app.synchronous && !readable(input.method);
const writerRequest = (app, input) => !!app.writerPort && protectedWrite(app, input);
const readOnly = () => bad(503, "Writes require a healthy primary and its paired standby.");
const validPort = port => Number.isInteger(port) && port >= 0 && port <= 65535;
const validPath = path => typeof path === "string" && path.length <= 8192 &&
  /^\/(?!\/)[!-~]*$/.test(path) && !/[\\#]|%(?![\da-f]{2})|%0[ad0]/i.test(path);
const waitFor = (signal, ms) => AbortSignal.any([signal, AbortSignal.timeout(ms)]);
const order = app => app.preferred === "local" ? ["local", "remote"] : ["remote", "local"];
const paused = () => bad(423, "Sharing is paused or the link has changed.");

function config(app) {
  const { id, port, backendPort, health = "/health", preferred = "local", token, synchronous = false,
    writerPort, writerHealth } = app;
  ensure(typeof id === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(id) && validPort(port) &&
    validPort(backendPort) && backendPort > 0 && validPath(health) && ["local", "remote"].includes(preferred) &&
    typeof synchronous === "boolean" && typeof token === "string" && /^[\w-]{43}$/.test(token), "Invalid app relay configuration.");
  if (writerPort !== undefined || writerHealth !== undefined) {
    ensure(synchronous && validPort(writerPort) && writerPort > 0 && writerHealth === "/rpc/writer_ready" &&
      (preferred === "local" || writerPort !== backendPort), "Invalid dedicated writer configuration.");
  }
  return { id, port, backendPort, health, preferred, token, synchronous, writerPort, writerHealth,
    listening: null, probes: {}, writerRevision: 0 };
}

// Each device names the same logical primary from its own perspective. Port
// numbers are machine-local and are never accepted from the other endpoint.
const writerHeaders = app => ({ "x-switchyard-primary": app.preferred, "x-switchyard-writer-health": app.writerHealth });
const matchesWriter = (app, headers) => !!app.writerPort && headers["x-switchyard-primary"] === order(app)[1] &&
  headers["x-switchyard-writer-health"] === app.writerHealth;
function forgetWriter(app) {
  app.writerRevision++;
  app.writerStatus = null;
}

// Do not copy credentials, cookies, routing headers, or hop-by-hop framing.
function allowed(headers, response = false) {
  const out = {};
  for (const key of response ? ["content-type"] : ["content-type", "idempotency-key"]) {
    const value = headers[key];
    if (value === undefined) continue;
    ensure(typeof value === "string" && /^[ -~]{1,512}$/.test(value), "Invalid header.");
    out[key] = value;
  }
  return out;
}

async function bytes(stream, limit) {
  if (!stream) return Buffer.alloc(0);
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    if ((size += chunk.byteLength) > limit) throw bad(413, "HTTP message too large.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function payload(req, method, path) {
  ensure(methods.has(method), "Unsupported method.", 405);
  ensure(validPath(path), "Expected a local request path.");
  ensure(!req.headers["content-encoding"], "Encoded request bodies are not supported.", 415);
  ensure(!(Number(req.headers["content-length"]) > requestLimit), "Request exceeds 2 MiB.", 413);
  const headers = allowed(req.headers);
  const body = await bytes(req.iterator({ destroyOnReturn: false }), requestLimit);
  ensure(!readable(method) || !body.length, "GET and HEAD require an empty body.");
  return { method, path, headers, body };
}

// Supplying a path separately keeps the destination fixed even for URLs in
// query strings. No proxy environment, redirect following, or connection reuse.
function local(port, { method, path, headers, body }, signal) {
  return new Promise((resolve, reject) => {
    const req = request({
      host, port, path, method, signal, agent: false,
      headers: body?.length ? { ...headers, "content-length": body.length } : headers,
    }, resolve);
    req.on("error", reject);
    req.on("upgrade", (_, socket) => { socket.destroy(); reject(new Error("Unsupported upgrade.")); });
    req.end(body);
  });
}

async function direct(app, input, signal) {
  const port = writerRequest(app, input) ? app.writerPort : app.backendPort;
  const response = await local(port, input, waitFor(signal, 30000));
  try {
    const status = response.statusCode;
    if (status >= 300 && status < 400 || response.headers["content-encoding"]) throw new Error("Unsupported reply.");
    const headers = allowed(response.headers, true);
    const body = await bytes(response, replyLimit);
    if (!response.complete) throw new Error("Incomplete reply.");
    return { status, headers, body };
  } finally { response.destroy(); }
}

export function createAppRelay({ pair, link, remote, apps = [] }) {
  const { id, pin, epoch, device } = pair;
  const peerId = device?.id;
  ensure(id && pin && epoch && peerId && typeof remote === "function" && Array.isArray(apps), "Invalid relay pairing.");
  const entries = apps.map(config);
  const ids = new Map(entries.map(app => [app.id, app]));
  const ports = entries.filter(app => app.port).map(app => app.port);
  const backends = entries.flatMap(app => [app.backendPort, app.writerPort]);
  ensure(ids.size === entries.length && new Set(ports).size === ports.length &&
    !backends.some(port => ports.includes(port)) &&
    !entries.some(app => app.writerPort && entries.some(other => other !== app &&
      (other.writerPort === app.writerPort || other.backendPort === app.writerPort))), "Duplicate app or conflicting port.");
  const active = new Set();
  let closed = false, shutdown, checking;
  function enabled() {
    const current = link.current();
    if (closed || current?.id !== id || current.pin !== pin || current.epoch !== epoch || current.device?.id !== peerId) return false;
    const view = link.status();
    return view.peer?.id === peerId && !view.paused && !view.peer.paused;
  }
  function check(signal) {
    if (signal.aborted || !enabled()) throw paused();
  }
  async function probe(app, side, signal, writing = false) {
    check(signal);
    const timeout = waitFor(signal, 2000);
    let ok = false;
    try {
      if (side === "local") {
        const reply = await local(app.backendPort, { method: "GET", path: app.health }, timeout);
        try {
          if (reply.statusCode >= 200 && reply.statusCode < 300) {
            await bytes(reply, 64 * 1024);
            ok = reply.complete;
          }
        } finally { reply.destroy(); }
      } else {
        const reply = await remote("/apps/" + app.id + "/health", { method: "GET", redirect: "error", signal: timeout });
        await reply.body?.cancel();
        if (reply.status === 423) throw paused();
        // Both enrollments must name the same writer. Two local primaries
        // must never treat each other as a ready standby.
        ok = reply.status === 204 && (!writing || (!reply.headers.has("x-switchyard-writer-health") &&
          reply.headers.get("x-switchyard-primary") === order(app)[1]));
      }
    } catch (error) { if (error.status === 423) throw paused(); }
    check(signal);
    app.probes[side] = { at: Date.now(), ok };
    return ok;
  }

  // A database readiness function must affirm synchronous commit availability.
  // A generic HTTP 200, a stale UI reading or a healthy read replica cannot.
  async function localWriter(app, signal) {
    check(signal);
    let response;
    try {
      response = await local(app.writerPort, { method: "GET", path: app.writerHealth }, waitFor(signal, 2000));
      if (response.statusCode !== 200 || response.headers["content-encoding"] ||
          !/^application\/json(?:;|$)/i.test(response.headers["content-type"] ?? "")) return false;
      const body = await bytes(response, 4096);
      return response.complete && JSON.parse(body.toString("utf8")) === true;
    } catch { return false; }
    finally { response?.destroy(); }
  }

  // null means we lack authenticated agreement. false means the matching
  // agent is reachable but its HTTP writer failed the readiness check.
  async function peerWriter(app, signal) {
    try {
      const reply = await remote("/apps/" + app.id + "/writer", {
        method: "GET", headers: writerHeaders(app), redirect: "error", signal: waitFor(signal, 3500),
      });
      await reply.body?.cancel();
      if (reply.status === 423) throw paused();
      if (!matchesWriter(app, Object.fromEntries(reply.headers))) return null;
      return reply.status === 204 ? true : reply.status === 503 ? false : null;
    } catch (error) {
      if (error.status === 423) throw paused();
      return null;
    }
  }

  async function writerFor(app, signal) {
    check(signal);
    const revision = ++app.writerRevision;
    let writer = null;
    try {
      const [here, there] = await Promise.all([localWriter(app, signal), peerWriter(app, signal)]);
      check(signal);
      if (there !== null) writer = order(app).find(side => side === "local" ? here : there) ?? null;
      return writer;
    } finally {
      if (revision === app.writerRevision) app.writerStatus = { writer, at: Date.now() };
    }
  }

  async function paired(app, input, signal) {
    const response = await remote("/apps/" + app.id + "/request", {
      method: "POST", redirect: "error", signal: waitFor(signal, 33000), body: input.body,
      headers: { ...input.headers, "x-switchyard-method": input.method, "x-switchyard-target": input.path,
        ...(writerRequest(app, input) ? writerHeaders(app) :
          protectedWrite(app, input) && { "x-switchyard-standby-checked": "1" }) },
    });
    if (response.headers.get("x-switchyard-backend") !== "1") {
      await response.body?.cancel();
      if (response.status === 423) throw paused();
      if (protectedWrite(app, input) && response.status === 503 && response.headers.get("x-switchyard-blocked") === "1") throw readOnly();
      throw new Error("Peer request failed.");
    }
    const headers = allowed(Object.fromEntries(response.headers), true);
    const body = await bytes(response.body, replyLimit);
    return { status: response.status, headers, body };
  }

  // Complete and bound the whole reply before sending any part to a caller.
  // Once a write has been handed to either transport, its outcome may be
  // unknown. An idempotency key never authorizes a second attempt here.
  async function route(app, input, signal) {
    let failed;
    const writing = protectedWrite(app, input);
    const dedicated = writerRequest(app, input);
    const writer = dedicated ? await writerFor(app, signal) : app.preferred;
    if (writing && (!writer || (!dedicated && !await probe(app, order(app)[1], signal, true)))) throw readOnly();
    for (const side of writing ? [writer] : order(app)) {
      if (!dedicated && !await probe(app, side, signal, writing)) {
        if (writing) throw readOnly();
        continue;
      }
      check(signal);
      try {
        const result = await (side === "local" ? direct : paired)(app, input, signal);
        check(signal);
        if (dedicated && result.status >= 500) forgetWriter(app);
        const reply = { ...result, side };
        if (result.status < 500 || !readable(input.method)) return reply;
        failed ??= reply;
      } catch (error) {
        if (dedicated) forgetWriter(app);
        check(signal);
        if (error.status === 423) throw paused();
        if (writing && error.status === 503 && error.publicMessage) throw error;
        if (!readable(input.method)) {
          if (!dedicated) app.probes[side] = { at: Date.now(), ok: false };
          throw Object.assign(bad(502, "Unknown result. This request was not retried."), { side });
        }
      }
      app.probes[side] = { at: Date.now(), ok: false };
    }
    if (failed) return failed;
    throw bad(503, "No healthy backend is available.");
  }

  async function client(app, req, res, signal) {
    const hosts = [host, "localhost"].map(name => name + ":" + app.listening);
    ensure(hosts.includes(req.headers.host) && req.socket.remoteAddress === host &&
      !["origin", "referer", "sec-fetch-site"].some(key => key in req.headers), "Local API clients only.", 403);
    if (!same(req.headers.authorization, "Bearer " + app.token)) {
      res.setHeader("www-authenticate", "Bearer");
      throw bad(401, "A local app key is required.");
    }
    check(signal);
    const input = await payload(req, req.method, req.url);
    const reply = await route(app, input, signal);
    check(signal);
    res.writeHead(reply.status, { ...reply.headers, "x-switchyard-computer": reply.side });
    res.end(reply.body);
  }

  // The session authenticates the pinned peer and pairing ID before dispatch.
  // Resolve only the local mapping, never recurse to another relay.
  async function peer(req, res, path, signal) {
    check(signal);
    const match = /^\/apps\/([a-zA-Z0-9_-]{1,64})\/(health|writer|request)$/.exec(path);
    const app = match && ids.get(match[1]);
    ensure(app, "Unknown app.", 404);
    if (match[2] !== "request") {
      ensure(req.method === "GET", "Invalid method.", 405);
      ensure(!req.headers["transfer-encoding"] && !Number(req.headers["content-length"]), "Unexpected health payload.");
      if (match[2] === "writer") {
        ensure(matchesWriter(app, req.headers), "Incompatible writer configuration.", 503);
        const ok = await localWriter(app, signal);
        check(signal);
        return res.writeHead(ok ? 204 : 503, writerHeaders(app)).end();
      }
      const ok = await probe(app, "local", signal);
      if (app.synchronous) res.setHeader("x-switchyard-primary", app.preferred);
      if (app.writerPort) res.setHeader("x-switchyard-writer-health", app.writerHealth);
      return res.writeHead(ok ? 204 : 503).end();
    }
    ensure(req.method === "POST", "Invalid method.", 405);
    const input = await payload(req, req.headers["x-switchyard-method"], req.headers["x-switchyard-target"]);
    // Check our own enrollment and local readiness. Never bounce an RPC
    // back to the caller, and never use a standby's read port for a write.
    if (writerRequest(app, input) || req.headers["x-switchyard-writer-health"] !== undefined) {
      if (!writerRequest(app, input) || !matchesWriter(app, req.headers) || !await localWriter(app, signal)) {
        forgetWriter(app);
        res.setHeader("x-switchyard-blocked", "1");
        throw readOnly();
      }
    } else if (protectedWrite(app, input)) {
      if (app.preferred !== "local" || req.headers["x-switchyard-standby-checked"] !== "1" ||
          !await probe(app, "local", signal)) {
        res.setHeader("x-switchyard-blocked", "1");
        throw readOnly();
      }
    } else ensure(await probe(app, "local", signal), "Unavailable backend.", 503);
    check(signal);
    const answer = await direct(app, input, signal).catch(error => {
      if (writerRequest(app, input)) forgetWriter(app);
      throw error;
    });
    if (writerRequest(app, input) && answer.status >= 500) forgetWriter(app);
    check(signal);
    res.writeHead(answer.status, { ...answer.headers, "x-switchyard-backend": "1" });
    res.end(answer.body);
  }

  async function serve(req, res, work) {
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    const controller = new AbortController();
    controller.signal.addEventListener("abort", () => { if (!req.complete) req.destroy(); }, { once: true });
    res.once("close", () => controller.abort());
    const timeout = setTimeout(() => req.destroy(), 15000);
    req.once("end", () => clearTimeout(timeout));
    try {
      ensure(active.size < 16, "Relay busy.", 429);
      active.add(controller);
      await work(controller.signal);
    } catch (error) {
      if (!req.complete) res.setHeader("connection", "close");
      if (error.side === "local" || error.side === "remote") res.setHeader("x-switchyard-computer", error.side);
      json(res, { error: error.publicMessage ?? "App request failed." }, error.publicMessage ? error.status : 502);
    } finally {
      clearTimeout(timeout);
      active.delete(controller);
    }
  }
  function handle(req, res, path) {
    return serve(req, res, signal => peer(req, res, path, signal));
  }
  const servers = entries.map(app => {
    const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 },
      (req, res) => serve(req, res, signal => client(app, req, res, signal)));
    server.maxConnections = 32;
    return server;
  });
  const startup = Promise.allSettled(servers.map(async (server, i) => {
    const app = entries[i];
    server.listen({ host, port: app.port });
    await once(server, "listening");
    const actual = server.address().port;
    ensure(!backends.includes(actual), "Conflicting backend port.");
    return app.listening = actual;
  }));
  const ready = startup.then(async results => {
    const failed = results.find(r => r.status === "rejected");
    if (failed) { await close(); throw failed.reason; }
    return results.map(r => r.value);
  });

  function status() {
    return entries.map(app => {
      const on = !!app.listening && enabled();
      const healthy = side => on && !!app.probes[side]?.ok && Date.now() - app.probes[side].at < 15000;
      const writer = on && app.writerStatus && Date.now() - app.writerStatus.at < 5000 &&
        link.status().peer?.online !== false ? app.writerStatus.writer : null;
      return { id: app.id, port: app.listening, preferred: app.preferred, enabled: on,
        local: healthy("local"), remote: healthy("remote"), selected: order(app).find(healthy) ?? null,
        ...(app.writerPort && { writer, writable: writer !== null }),
        checkedAt: Math.max(app.probes.local?.at ?? 0, app.probes.remote?.at ?? 0) || null };
    });
  }
  async function refresh() {
    if (!enabled()) return;
    const controller = new AbortController();
    active.add(controller);
    try {
      await Promise.allSettled(entries.flatMap(app => [
        ...order(app).map(side => probe(app, side, controller.signal)),
        ...(app.writerPort ? [writerFor(app, controller.signal)] : []),
      ]));
    } finally { active.delete(controller); }
  }
  function tick() {
    return checking ??= refresh().finally(() => { checking = undefined; });
  }
  function interrupt() {
    for (const controller of active) controller.abort();
    for (const app of entries) { app.probes = {}; forgetWriter(app); }
  }
  function close() {
    closed = true;
    interrupt();
    // A listen may still be waiting on the event loop during an unlink.
    return shutdown ??= startup.then(async () => {
      await Promise.all(servers.map(async (server, i) => {
        if (!server.listening) return;
        const stopped = once(server, "close");
        server.close();
        server.closeAllConnections();
        await stopped;
        entries[i].listening = null;
      }));
    });
  }
  return { ready, tick, status, handle, interrupt, close };
}
