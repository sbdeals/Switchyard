/**
 * The door of the assistant's computer.
 *
 * The assistant runs on a closed network on which this program is the only other
 * machine. So everything it can reach is written down here:
 *
 *   8080  Switchyard's tools (/mcp) and the brain (/v1/..., /anthropic/v1/..., /codex/...), relayed to the dashboard.
 *         The dashboard checks the key, asks the owner, and adds the real model key.
 *         The tools open for the assistant's own key and are closed right here for every other one:
 *         a coding helper that borrows the brain has a key for the brain alone.
 *   3128  The internet, while the owner has that door open. While it is closed, only the few
 *         addresses that a helper needs the owner has signed in to (Claude Code, Codex).
 *         Never the home network, this computer or other apps. Every site asked for is written down.
 *
 * and everything that can reach it, from the dashboard's side:
 *
 *   9120, 8642  the conversation, relayed to the assistant
 *   8099        opens and closes the internet door, and tells which sites were asked for
 *
 * No dependencies, no files, no state worth keeping: after a restart the internet
 * is closed until the dashboard says otherwise.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { lstatSync, unlinkSync } from "node:fs";
import { Agent, createServer, request } from "node:http";
import { BlockList, connect, createServer as createRelay, isIP } from "node:net";

const env = process.env;
const DASHBOARD = env.DASHBOARD_URL;
const ASSISTANT = env.ASSISTANT_HOST ?? "switchyard-assistant";
const UPSTREAM = env.UPSTREAM_PROXY ? new URL(env.UPSTREAM_PROXY) : null;
const [INSIDE, INTERNET, CONTROL] = (env.DOOR_PORTS ?? "8080,3128,8099").split(",").map(Number);
const RELAYED = (env.RELAY_PORTS ?? "9120,8642").split(",").filter(Boolean).map((pair) => pair.split(":").map(Number));
if (!DASHBOARD || !env.CONTROL_KEY || !env.TOOLS_KEY_HASH) throw new Error("DASHBOARD_URL, CONTROL_KEY and TOOLS_KEY_HASH are needed");
/** Only its hash: whoever looks in here finds no key that opens anything. */
const TOOLS_KEY = Buffer.from(env.TOOLS_KEY_HASH, "hex");
const hash = (text) => createHash("sha256").update(text ?? "").digest();

const startedAt = Date.now();
const json = (res, status, body) => {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};

// ---- to the dashboard ---------------------------------------------------------------------------------------------

const agent = new Agent({ keepAlive: true, maxSockets: 64 });
const PASSED_ON = new Set([
  "authorization", "x-api-key", "content-type", "content-length", "transfer-encoding", "accept", "user-agent",
  "mcp-session-id", "mcp-protocol-version", "mcp-method", "mcp-name", "last-event-id", "anthropic-version", "anthropic-beta",
]);

function placeFor(url) {
  const { pathname, search } = URL.parse(`http://door${url}`) ?? {};
  if (!pathname) return null;
  if (pathname === "/mcp") return "/api/agent/door/mcp";
  // The three ways in which brains are spoken to (assistant/home.ts).
  if (/^\/(v1|anthropic\/v1|codex)\/[\w./:-]{1,120}$/.test(pathname)) return `/api/agent/door/model${pathname}${search}`;
  return null;
}

/** Whatever a program sends: at worst its own connection ends, never the door. */
const safely = (work) => async (req, answer, ...more) => {
  try { await work(req, answer, ...more); } catch (error) { console.error("[door]", error.message); answer.destroy(); }
};

const without = (headers, ...names) => Object.fromEntries(Object.entries(headers).filter(([name]) => !names.includes(name)));

const AWAY = { error: { message: "Switchyard is restarting. Try again in a few seconds." } };

/**
 * The assistant listens here for news ("the list of tools has changed"), and
 * gives up for good when that line ends twice. So it stays open while
 * Switchyard restarts.
 */
function listen(place, headers, res) {
  let out;
  let waiting;
  const again = () => {
    if (!res.headersSent) return json(res, 503, AWAY);
    clearTimeout(waiting);
    if (!res.destroyed) waiting = setTimeout(open, 1_000);
  };
  const open = () => {
    out = request(new URL(place, DASHBOARD), { headers, agent }, (answer) => {
      answer.on("error", () => {}).on("close", again);
      if (answer.statusCode === 200) {
        if (!res.headersSent) res.writeHead(200, without(answer.headers, "connection", "keep-alive", "set-cookie"));
        return answer.on("data", (piece) => res.write(piece));
      }
      answer.resume();
      // It is there, and says no.
      if (answer.statusCode < 500) { if (!res.headersSent) res.writeHead(answer.statusCode); res.end(); }
    }).on("error", again).end();
  };
  res.on("close", () => { clearTimeout(waiting); out.destroy(); });
  open();
}

const inside = createServer(safely((req, res) => {
  const place = placeFor(req.url);
  if (!place) return json(res, 404, { error: { message: "There is nothing here. This door leads to /mcp and /v1/." } });
  if (place === "/api/agent/door/mcp" && !timingSafeEqual(hash(req.headers.authorization), TOOLS_KEY)) return json(res, 401, { error: { message: "This key isn't for these tools." } });
  const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => PASSED_ON.has(name)));
  if (place === "/api/agent/door/mcp" && req.method === "GET") return listen(place, headers, res);
  const out = request(new URL(place, DASHBOARD), { method: req.method, headers, agent }, (answer) => {
    res.writeHead(answer.statusCode, without(answer.headers, "connection", "keep-alive", "set-cookie"));
    answer.pipe(res);
    answer.on("error", () => res.destroy());
  });
  out.on("error", () => json(res, 503, AWAY));
  res.on("close", () => { if (!res.writableFinished) out.destroy(); });
  req.on("error", () => out.destroy());
  req.pipe(out);
}));

// ---- to the internet ----------------------------------------------------------------------------------------------

let internet = false;
let hosts = new Set();
// A job's commands never inherit the model client's provider exceptions.
const workerSockets = new WeakSet();
const isOpen = ({ host, port, worker }) => internet || (!worker && port === 443 && hosts.has(host));
/** Every open connection, and where it leads. */
const tunnels = new Map();
const MOST_TUNNELS = 256;
const visits = [];
let visitCount = 0;

const closed = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
]) closed.addSubnet(net, bits, "ipv4");
const open6 = new BlockList();
open6.addSubnet("2000::", 3, "ipv6");
const closed6 = new BlockList();
// Addresses that carry another address inside them, which could be one at home.
for (const [net, bits] of [["2001::", 32], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]]) closed6.addSubnet(net, bits, "ipv6");

export function isPublic(address) {
  const kind = isIP(address);
  if (kind === 4) return !closed.check(address, "ipv4");
  return kind === 6 && open6.check(address, "ipv6") && !closed6.check(address, "ipv6");
}

const HOME_NAME = /(^|\.)(localhost|local|localdomain|internal|intranet|lan|home|corp|private|home\.arpa)$/;
const HOME = "it is in the home network, which stays closed";

function writeDown(host, port, allowed, reason = "") {
  const last = visits.findLast((visit) => visit.host === host && visit.allowed === allowed);
  if (last && Date.now() - last.at < 60_000) return;
  visits.push({ n: ++visitCount, at: Date.now(), host, port, allowed, reason });
  if (visits.length > 1000) visits.shift();
}

/** Looks the name up once and hands on the addresses, so that it cannot lead somewhere else a moment later. */
async function mayVisit(rawHost, port, worker) {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "").slice(0, 255);
  const no = (reason) => { writeDown(host, port, false, reason); return { reason }; };
  if (!/^[\w.:-]+$/.test(host)) return { reason: "this is not an address" };
  if (!isOpen({ host, port, worker })) return no("the internet door is closed");
  if (port !== 443 && port !== 80) return no("only web pages can be reached (ports 80 and 443)");
  let addresses;
  if (isIP(host)) addresses = [{ address: host, family: isIP(host) }];
  else if (!host.includes(".") || HOME_NAME.test(host)) return no(HOME);
  else {
    // Resolvers disagree on abbreviated, octal and hexadecimal IPv4 addresses.
    // Only accept numeric hosts that passed isIP above.
    if (host.split(".").every((label) => /^(?:\d*|0x[\da-f]*)$/.test(label))) return no(HOME);
    addresses = await lookup(host, { all: true }).catch(() => []);
    if (!addresses.length && !UPSTREAM) return no("there is no such address");
  }
  if (addresses.some(({ address }) => !isPublic(address))) return no(HOME);
  if (!isOpen({ host, port, worker })) return no("the internet door is closed");
  if (tunnels.size >= MOST_TUNNELS) return no("too many connections at once");
  writeDown(host, port, true);
  return { host, port, addresses, worker };
}

function dial({ host, port, addresses }) {
  if (!UPSTREAM) {
    return Promise.resolve(connect({
      host, port, autoSelectFamily: true,
      lookup: (_, options, answer) => (options.all ? answer(null, addresses) : answer(null, addresses[0].address, addresses[0].family)),
    }));
  }
  // This computer itself only gets out through another proxy.
  return new Promise((resolve, reject) => {
    const login = UPSTREAM.username ? { "proxy-authorization": `Basic ${Buffer.from(`${decodeURIComponent(UPSTREAM.username)}:${decodeURIComponent(UPSTREAM.password)}`).toString("base64")}` } : {};
    const name = isIP(host) === 6 ? `[${host}]` : host;
    request({ host: UPSTREAM.hostname, port: UPSTREAM.port || 80, method: "CONNECT", path: `${name}:${port}`, headers: { host: `${name}:${port}`, ...login } })
      .on("connect", (answer, socket) => (answer.statusCode === 200 ? resolve(socket) : (socket.destroy(), reject(new Error(`the proxy said ${answer.statusCode}`)))))
      .on("response", (answer) => { answer.resume(); reject(new Error(`the proxy said ${answer.statusCode}`)); })
      .on("error", reject).end();
  });
}

const refusal = (reason) => `This can't be reached: ${reason}. Only the owner can open doors, in Switchyard.\n`;

const outside = createServer(safely(async (req, res) => {
  // An ordinary http:// page. (https goes through "connect" below.)
  const url = URL.parse(req.url);
  if (url?.protocol !== "http:") return json(res, 400, { error: "This is a proxy for http and https." });
  const port = Number(url.port || 80);
  const visit = await mayVisit(url.hostname, port, workerSockets.has(req.socket));
  if (visit.reason) { res.writeHead(403, { "content-type": "text/plain" }); return res.end(refusal(visit.reason)); }
  const headers = without(req.headers, "proxy-connection", "proxy-authorization", "connection");
  let socket;
  try { socket = await dial(visit); } catch { return res.writeHead(502).end(); }
  tunnels.set(socket, visit);
  socket.on("close", () => tunnels.delete(socket));
  const out = request({ createConnection: () => socket, method: req.method, path: url.pathname + url.search, headers: { ...headers, host: url.host, connection: "close" } }, (answer) => {
    res.writeHead(answer.statusCode, answer.headers);
    answer.pipe(res);
  });
  out.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
  // Closed while the connection was being made.
  if (!isOpen(visit)) socket.destroy();
  res.on("close", () => out.destroy());
  req.pipe(out);
}));

outside.on("connect", safely(async (req, socket, head) => {
  socket.on("error", () => socket.destroy());
  const [, host, port] = /^(\[[\da-f:.]+\]|[^:]+):(\d+)$/i.exec(req.url) ?? [];
  if (!host) return socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  const visit = await mayVisit(host, Number(port), workerSockets.has(socket));
  if (visit.reason) {
    const text = refusal(visit.reason);
    return socket.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\ncontent-length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
  }
  let to;
  try { to = await dial(visit); } catch { return socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); }
  let begun = false;
  const end = () => {
    tunnels.delete(to);
    to.destroy();
    if (begun) socket.destroy(); else socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
  };
  tunnels.set(to, visit);
  to.on("error", end).on("close", end);
  socket.on("close", () => { begun = true; end(); });
  const begin = () => {
    begun = true;
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) to.write(head);
    socket.pipe(to).pipe(socket);
  };
  if (!isOpen(visit)) to.destroy();
  else if (to.connecting) to.once("connect", begin);
  else begin();
}));

// ---- from the dashboard -------------------------------------------------------------------------------------------

const KEY = hash(`Bearer ${env.CONTROL_KEY}`);

const control = createServer(safely(async (req, res) => {
  if (!timingSafeEqual(hash(req.headers.authorization), KEY)) return json(res, 401, { error: "no" });
  if (req.method === "POST") {
    let text = "";
    for await (const chunk of req) if ((text += chunk).length > 10_000) return json(res, 413, { error: "too long" });
    try {
      const wanted = JSON.parse(text);
      internet = wanted.internet === true;
      hosts = new Set(Array.isArray(wanted.hosts) ? wanted.hosts.filter((host) => typeof host === "string") : []);
    } catch { return json(res, 400, { error: "not JSON" }); }
    // Closed means closed: also what is still open.
    for (const [socket, visit] of tunnels) if (!isOpen(visit)) socket.destroy();
  }
  const after = Number(new URL(req.url, "http://door").searchParams.get("after") ?? 0);
  json(res, 200, { startedAt, internet, hosts: [...hosts], visits: visits.filter(({ n }) => n > after) });
}));

function relay(from, to = from) {
  createRelay({ allowHalfOpen: true }, (socket) => {
    const target = connect({ host: ASSISTANT, port: to, allowHalfOpen: true });
    const end = () => { socket.destroy(); target.destroy(); };
    socket.on("error", end).on("close", end);
    target.on("error", end).on("close", end);
    socket.setNoDelay(true);
    target.setNoDelay(true);
    socket.pipe(target).pipe(socket);
  }).listen(from);
}

// The owner may take an hour to say OK, and a model may think for minutes.
for (const server of [inside, outside, control]) Object.assign(server, { requestTimeout: 0, timeout: 0, keepAliveTimeout: 65_000 });
inside.listen(INSIDE);
outside.listen(INTERNET);
// Workers have no network. This separate volume holds only the proxy socket,
// so they cannot contact the assistant, control port or model endpoints.
if (env.CODER_PROXY_SOCKET) {
  const path = env.CODER_PROXY_SOCKET;
  if (lstatSync(path, { throwIfNoEntry: false })?.isSocket()) unlinkSync(path);
  createRelay({ allowHalfOpen: true }, (socket) => {
    workerSockets.add(socket);
    outside.emit("connection", socket);
  }).listen({ path, writableAll: true });
}
control.listen(CONTROL, () => console.log("The door is there. The internet is closed."));
for (const [from, to] of RELAYED) relay(from, to);
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => process.exit(0));
process.on("uncaughtException", (error) => console.error("[door]", error.message));
