// One stable, private entry point. Only the supervisor can change its target.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, request } from "node:http";

const address = "127.0.0.1", machine = "x-switchyard-computer";
const approved = host => host === "windows" || host === "mac";

async function text(stream, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
    if ((size += chunk.length) > limit) throw Error("Oversized trial message.");
    chunks.push(chunk);
  }
  if (!stream.complete) throw Error("Incomplete trial message.");
  return Buffer.concat(chunks).toString("utf8");
}

// No redirects, ambient proxy, connection reuse or retries.
async function call(port, path, auth, body) {
  const req = request({ hostname: address, port, path, agent: false,
    method: body === undefined ? "GET" : "POST", signal: AbortSignal.timeout(auth ? 45000 : 3000),
    headers: auth ? { authorization: auth, ...(body !== undefined && { "content-type": "application/json" }) } : {},
  });
  try {
    // Keep the error handler until the body finishes, including late timeouts.
    const res = await new Promise((resolve, reject) => {
      req.once("response", resolve).once("error", reject).end(body);
    });
    return { status: res.statusCode, host: res.headers[machine], data: await text(res, auth ? 2 * 1024 * 1024 : 64) };
  } finally { req.destroy(); }
}

export async function openRoute(web, current) {
  const key = Buffer.from("Bearer " + randomBytes(32).toString("base64url"));
  let closed = false;
  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (req, res) => {
    const reply = (status, value = {}, host) => {
      if (res.destroyed || res.headersSent) return;
      res.writeHead(status, { "cache-control": "no-store", "content-type": "application/json",
        connection: "close", ...(host && { [machine]: host }) });
      res.end(JSON.stringify(value));
    };
    if (req.socket.remoteAddress !== address || req.headers.host !== address + ":" + port ||
        ["origin", "referer", "sec-fetch-site"].some(k => k in req.headers)) return reply(403);
    const auth = Buffer.from(req.headers.authorization ?? "");
    if (auth.length !== key.length || !timingSafeEqual(auth, key)) return reply(401);
    if (req.url !== "/entries") return reply(404);
    const write = req.method === "POST";
    if (!write && req.method !== "GET") return reply(405);
    let row;
    if (write) {
      if (req.headers["content-type"] !== "application/json") return reply(415);
      try { row = JSON.parse(await text(req, 65536)); } catch { return reply(400); }
      if (!row || typeof row.id !== "string" || typeof row.note !== "string" || Object.keys(row).length !== 2) return reply(400);
    }
    let dispatched = false;
    try {
      const host = current();
      const valid = () => !closed && !res.destroyed && current() === host;
      if (!approved(host) || !await web.check(host) || !valid()) return reply(503);
      if (!write) {
        const rows = await web.list(host);
        return valid() ? reply(200, { rows }, host) : reply(503);
      }
      const ready = await call(web.port(host), "/rpc/writer_ready");
      if (ready.status !== 200 || ready.data.trim() !== "true" || !valid()) return reply(503);
      dispatched = true;
      if (!await web.insert(host, row)) return reply(502);
      return reply(201, {}, host);
    } catch { return reply(dispatched ? 502 : 503); }
  });
  server.maxConnections = 16;
  server.listen(0, address);
  await once(server, "listening");
  const port = server.address().port;
  async function perform(write, row) {
    if (closed) throw Error("Trial route closed.");
    const body = write ? JSON.stringify({ id: row.id, note: row.note }) : undefined;
    const { status, host, data } = await call(port, "/entries", key.toString(), body);
    if (status !== (write ? 201 : 200) || !approved(host)) {
      throw Object.assign(Error("Trial route returned " + status + "."), { status });
    }
    return write ? { host } : { host, rows: JSON.parse(data).rows };
  }
  async function close() {
    if (closed) return;
    closed = true;
    const done = once(server, "close");
    server.close();
    server.closeAllConnections();
    await done;
  }
  return { url: "http://" + address + ":" + port + "/entries", insert: row => perform(true, row), list: () => perform(false), close };
}
