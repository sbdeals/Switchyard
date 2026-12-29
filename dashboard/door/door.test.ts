import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, createServer as createTcp, type AddressInfo, type Server as TcpServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const DOOR = path.join(import.meta.dirname, "door.mjs");
const KEY = "control-key-for-tests";
/** What the assistant shows for Switchyard's tools. The door knows it only as its hash. */
const TOOLS = { authorization: "Bearer token" };
const TOOLS_KEY_HASH = createHash("sha256").update(TOOLS.authorization).digest("hex");
const started: ChildProcess[] = [];
const listening = async <T extends Server | TcpServer>(server: T) => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
};
const freePort = async () => {
  const server = createTcp();
  const port = await listening(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
};

async function openDoor(more: Record<string, string> = {}) {
  const [inside, internet, control, relay] = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
  const child = spawn(process.execPath, [DOOR], {
    env: { PATH: process.env.PATH, NODE_ENV: "test", CONTROL_KEY: KEY, TOOLS_KEY_HASH, DOOR_PORTS: [inside, internet, control].join(","), RELAY_PORTS: "", ASSISTANT_HOST: "127.0.0.1", ...more, ...(more.TARGET ? { RELAY_PORTS: `${relay}:${more.TARGET}` } : {}) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  started.push(child);
  await new Promise((resolve) => child.stdout!.once("data", resolve));
  const tell = async (state?: object, after = 0) => (await fetch(`http://127.0.0.1:${control}/state?after=${after}`, {
    headers: { authorization: `Bearer ${KEY}` }, ...(state ? { method: "POST", body: JSON.stringify(state) } : {}),
  })).json() as Promise<{ internet: boolean; hosts: string[]; visits: { host: string; allowed: boolean; reason: string }[] }>;
  return { inside, internet, control, relay, tell };
}

/** What a program behind the proxy gets for "CONNECT host:port". */
const tunnel = (proxy: number | string, target: string) => new Promise<{ status: number; text: string; socket: Socket }>((resolve, reject) => {
  const socket = typeof proxy === "string" ? connect(proxy) : connect(proxy, "127.0.0.1");
  socket.once("connect", () => socket.write(`CONNECT ${target} HTTP/1.1\r\nhost: ${target}\r\n\r\n`));
  socket.once("data", (data) => resolve({ status: Number(data.toString().split(" ")[1]), text: data.toString(), socket }));
  socket.on("error", reject);
});

let dashboard: Server;
let seen: { method?: string; url?: string; headers: IncomingMessage["headers"]; body: string; aborted: boolean }[] = [];
let door: Awaited<ReturnType<typeof openDoor>>;

beforeAll(async () => {
  dashboard = createServer(async (req, res) => {
    const call = { method: req.method, url: req.url, headers: req.headers, body: "", aborted: false };
    seen.push(call);
    res.on("close", () => { call.aborted = !res.writableFinished; });
    for await (const chunk of req) call.body += chunk;
    if (req.url?.includes("slow")) {
      res.writeHead(200, { "content-type": "text/event-stream", "set-cookie": "a=b" });
      res.write("data: 1\n\n");
      return;
    }
    res.writeHead(201, { "content-type": "application/json", "mcp-session-id": "s1" }).end(JSON.stringify({ got: call.body }));
  });
  door = await openDoor({ DASHBOARD_URL: `http://127.0.0.1:${await listening(dashboard)}` });
});
afterAll(() => { for (const child of started) child.kill(); dashboard.close(); });

describe("the way to the dashboard", () => {
  it("leads to the tools and the brain, and nowhere else", async () => {
    seen = [];
    const answer = await fetch(`http://127.0.0.1:${door.inside}/mcp`, { method: "POST", body: "{}", headers: { ...TOOLS, cookie: "session=x", "x-forwarded-for": "1.2.3.4", "mcp-session-id": "s1" } });
    expect(answer.status).toBe(201);
    expect(answer.headers.get("mcp-session-id")).toBe("s1");
    expect(await answer.json()).toEqual({ got: "{}" });
    await fetch(`http://127.0.0.1:${door.inside}/v1/chat/completions?x=1`, { method: "POST", body: "hi" });
    expect(seen.map(({ method, url }) => `${method} ${url}`)).toEqual(["POST /api/agent/door/mcp", "POST /api/agent/door/model/v1/chat/completions?x=1"]);
    expect(seen[0].headers).toMatchObject({ authorization: "Bearer token", "mcp-session-id": "s1" });
    expect(seen[0].headers.cookie ?? seen[0].headers["x-forwarded-for"]).toBeUndefined();
    // A helper's key is for the brain alone, and doesn't even get to the dashboard with it.
    seen = [];
    for (const method of ["GET", "POST", "DELETE"]) for (const headers of [{}, { authorization: "Bearer a-helper" }, { authorization: "token" }, { "x-api-key": "token" }]) {
      expect((await fetch(`http://127.0.0.1:${door.inside}/mcp`, { method, headers: headers as Record<string, string> })).status).toBe(401);
    }
    expect(seen).toEqual([]);
    for (const path of ["/", "/api/agents", "/api/agent/agents", "/v1/../../api/agent/agents", "/v1/%2e%2e/%2e%2e/api/agent/agents", "/mcp/../api/agent/agents", "//evil/mcp", "//", "/%"]) {
      const { status } = await new Promise<{ status?: number }>((resolve) => request({ port: door.inside, path }, (res) => { res.resume(); resolve({ status: res.statusCode }); }).end());
      expect(status, path).toBe(404);
    }
    expect(seen).toEqual([]);
  });

  it("hands on every piece at once, and a stop as well", async () => {
    seen = [];
    const stop = new AbortController();
    const answer = await fetch(`http://127.0.0.1:${door.inside}/v1/slow`, { signal: stop.signal });
    const { value } = await answer.body!.getReader().read();
    expect(Buffer.from(value!).toString()).toBe("data: 1\n\n");
    expect(answer.headers.get("set-cookie")).toBeNull();
    stop.abort();
    await expect.poll(() => seen[0].aborted).toBe(true);
  });

  it("keeps the line for news open while Switchyard restarts", async () => {
    let calls = 0;
    const open: ServerResponse[] = [];
    const restarting = createServer((req, res) => {
      calls += 1;
      if (calls === 2) return void res.writeHead(500).end();
      if (calls === 4) return void res.writeHead(401).end("no");
      res.writeHead(200, { "content-type": "text/event-stream" }).write(`data: ${calls}\n\n`);
      open.push(res);
    });
    const { inside } = await openDoor({ DASHBOARD_URL: `http://127.0.0.1:${await listening(restarting)}` });
    const answer = await fetch(`http://127.0.0.1:${inside}/mcp`, { headers: TOOLS });
    const reader = answer.body!.pipeThrough(new TextDecoderStream()).getReader();
    expect((await reader.read()).value).toBe("data: 1\n\n");
    open[0].destroy();
    expect((await reader.read()).value).toBe("data: 3\n\n");
    // Its key is no longer right: there will be no news.
    open[1].end();
    expect((await reader.read().catch(() => ({ done: true }))).done).toBe(true);
    restarting.close();
  });

  it("closes the line for news when the assistant leaves", async () => {
    seen = [];
    const stop = new AbortController();
    const slow = createServer((_, res) => { res.writeHead(200).write("data: 1\n\n"); res.on("close", () => seen.push({ headers: {}, body: "", aborted: true })); });
    const { inside } = await openDoor({ DASHBOARD_URL: `http://127.0.0.1:${await listening(slow)}` });
    await (await fetch(`http://127.0.0.1:${inside}/mcp`, { signal: stop.signal, headers: TOOLS })).body!.getReader().read();
    stop.abort();
    await expect.poll(() => seen.length).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(seen).toHaveLength(1);
    slow.close();
  });

  it("says that Switchyard is away instead of hanging", async () => {
    const lost = await openDoor({ DASHBOARD_URL: `http://127.0.0.1:${await freePort()}` });
    const answer = await fetch(`http://127.0.0.1:${lost.inside}/mcp`, { method: "POST", body: "{}", headers: TOOLS });
    expect(answer.status).toBe(503);
    expect((await answer.json()).error.message).toContain("restarting");
  });
});

describe("the way to the internet", () => {
  it("is closed at first, and says who can open it", async () => {
    const { status, text } = await tunnel(door.internet, "example.com:443");
    expect(status).toBe(403);
    expect(text).toContain("Only the owner can open doors");
    expect((await door.tell()).visits.at(-1)).toMatchObject({ host: "example.com", allowed: false, reason: "the internet door is closed" });
  });

  it("never leads home, however the address is written", async () => {
    const answered = createServer((_, res) => res.end("secret"));
    const port = await listening(answered);
    await door.tell({ internet: true });
    for (const host of [
      "127.0.0.1", "localhost", "10.0.0.5", "172.17.0.1", "192.168.1.1", "169.254.169.254", "100.100.1.1", "0.0.0.0", "[::1]", "[::ffff:127.0.0.1]", "[::ffff:7f00:1]", "[fd00::1]",
      "[fe80::1]", "[64:ff9b::7f00:1]", "[2002:7f00:1::]", "2130706433", "0x7f.1", "0177.0.0.1", "127.1", "nas.local", "dokploy", "host.docker.internal", "LOCALHOST.", "router.home.arpa",
    ]) {
      for (const at of [443, 80]) expect((await tunnel(door.internet, `${host}:${at}`)).status, `${host}:${at}`).toBe(403);
    }
    expect((await tunnel(door.internet, `127.0.0.1:${port}`)).status).toBe(403);
    expect((await tunnel(door.internet, "8.8.8.8:22")).text).toContain("only web pages");
    const plain = await new Promise<number | undefined>((resolve) => request({ port: door.internet, path: `http://127.0.0.1:80/` }, (res) => { res.resume(); resolve(res.statusCode); }).end());
    expect(plain).toBe(403);
    await door.tell({ internet: false });
    answered.close();
  });

  it("goes through this computer's own proxy if it has one, and is cut the moment it is closed", async () => {
    const asked: string[] = [];
    const upstream = createServer();
    upstream.on("connect", (req, socket) => { asked.push(`${req.url} ${req.headers["proxy-authorization"]}`); socket.write("HTTP/1.1 200 OK\r\n\r\nhello"); });
    const proxied = await openDoor({ DASHBOARD_URL: "http://127.0.0.1:9", UPSTREAM_PROXY: `http://user:pass@127.0.0.1:${await listening(upstream)}` });
    await proxied.tell({ internet: true });
    const { status, socket } = await tunnel(proxied.internet, "93.184.216.34:443");
    expect(status).toBe(200);
    expect(asked).toEqual([`93.184.216.34:443 Basic ${Buffer.from("user:pass").toString("base64")}`]);
    expect((await proxied.tell()).visits).toMatchObject([{ host: "93.184.216.34", allowed: true }]);
    const cut = new Promise((resolve) => socket.on("close", resolve));
    await proxied.tell({ internet: false });
    await cut;
    upstream.close();
  });

  it("lets a helper reach its own maker, and nothing else, while the internet is closed", async () => {
    const upstream = createServer();
    upstream.on("connect", (_, socket) => socket.write("HTTP/1.1 200 OK\r\n\r\nhello"));
    const proxied = await openDoor({ DASHBOARD_URL: "http://127.0.0.1:9", UPSTREAM_PROXY: `http://127.0.0.1:${await listening(upstream)}` });
    const hosts = ["api.maker.example"];
    expect(await proxied.tell({ internet: false, hosts })).toMatchObject({ internet: false, hosts });
    const maker = await tunnel(proxied.internet, "API.maker.example:443");
    expect(maker.status).toBe(200);
    for (const other of ["maker.example:443", "evil-api.maker.example:443", "api.maker.example.evil.example:443", "api.maker.example:80", "api.maker.example:8443", "93.184.216.34:443"]) {
      expect((await tunnel(proxied.internet, other)).status, other).toBe(403);
    }

    await proxied.tell({ internet: true, hosts });
    const page = await tunnel(proxied.internet, "news.example:443");
    expect(page.status).toBe(200);
    const pageCut = new Promise((resolve) => page.socket.on("close", resolve));
    await proxied.tell({ internet: false, hosts });
    await pageCut;
    expect(maker.socket.destroyed).toBe(false);

    const makerCut = new Promise((resolve) => maker.socket.on("close", resolve));
    expect((await proxied.tell({ internet: false })).hosts).toEqual([]);
    await makerCut;
    upstream.close();
  });

  it.runIf(process.platform === "linux")("limits worker sockets to the web grant and cuts even an allowed maker when revoked", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "door-"));
    const socketPath = path.join(dir, "web.sock");
    const upstream = createServer();
    const asked: string[] = [];
    upstream.on("connect", (req, socket) => { asked.push(req.url!); socket.write("HTTP/1.1 200 OK\r\n\r\nhello"); });
    try {
      const web = await openDoor({ CODER_PROXY_SOCKET: socketPath, DASHBOARD_URL: "http://127.0.0.1:9", UPSTREAM_PROXY: `http://127.0.0.1:${await listening(upstream)}` });
      const hosts = ["93.184.216.34"];
      const target = hosts[0] + ":443";
      await web.tell({ internet: false, hosts });
      expect((await tunnel(socketPath, target)).status).toBe(403);
      await web.tell({ internet: true, hosts });
      expect((await tunnel(socketPath, "127.0.0.1:443")).status).toBe(403);
      const plain = await new Promise((resolve, reject) => request({ socketPath, path: "http://10.0.0.1/" }, (res) => {
        res.resume();
        resolve(res.statusCode);
      }).on("error", reject).end());
      expect(plain).toBe(403);
      const active = await tunnel(socketPath, target);
      expect(active.status).toBe(200);
      const closed = new Promise((resolve) => active.socket.once("close", resolve));
      await web.tell({ internet: false, hosts });
      await closed;
      expect((await tunnel(socketPath, target)).status).toBe(403);
      expect(asked).toEqual([target]);
    } finally {
      upstream.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("has no way home for a helper either", async () => {
    await door.tell({ internet: false, hosts: ["localhost", "127.0.0.1", "nas.local", 7, "*"] });
    for (const host of ["localhost", "127.0.0.1", "nas.local"]) expect((await tunnel(door.internet, `${host}:443`)).status, host).toBe(403);
    await door.tell({ internet: false });
  });
});

it("stays open whatever a program sends", async () => {
  const say = (port: number, text: string) => new Promise<void>((resolve) => {
    const socket = connect(port, "127.0.0.1", () => socket.end(text));
    socket.on("error", () => resolve()).on("close", () => resolve()).resume();
  });
  await door.tell({ internet: true });
  for (const port of [door.inside, door.internet, door.control]) {
    for (const text of ["\0\0\0", "GET http://[ HTTP/1.1\r\nhost: a\r\n\r\n", "CONNECT :::::1 HTTP/1.1\r\nhost: a\r\n\r\n", "CONNECT a.b:99999 HTTP/1.1\r\nhost: a\r\n\r\n", "GET http://8.8.8.8/\u00e9 HTTP/1.1\r\nhost: a\r\n\r\n", "OPTIONS * HTTP/1.1\r\nhost: a\r\n\r\n"]) await say(port, text);
  }
  expect((await door.tell({ internet: false })).internet).toBe(false);
});

describe("the way in", () => {
  it("only lets the dashboard change something", async () => {
    for (const authorization of ["", "Bearer wrong", KEY]) {
      expect((await fetch(`http://127.0.0.1:${door.control}/state`, { method: "POST", body: '{"internet":true}', headers: { authorization } })).status).toBe(401);
    }
    expect((await door.tell()).internet).toBe(false);
    expect((await door.tell({ internet: "yes" })).internet).toBe(false);
  });

  it("carries the conversation to the assistant and back", async () => {
    const assistant = createTcp((socket) => socket.on("data", (data) => socket.end(`heard ${data}`)));
    const relayed = await openDoor({ DASHBOARD_URL: "http://127.0.0.1:9", TARGET: String(await listening(assistant)) });
    const heard = await new Promise<string>((resolve) => {
      const socket = connect(relayed.relay, "127.0.0.1", () => socket.write("hello"));
      let text = "";
      socket.on("data", (data) => { text += data; }).on("close", () => resolve(text));
    });
    expect(heard).toBe("heard hello");
    assistant.close();
  });
});
