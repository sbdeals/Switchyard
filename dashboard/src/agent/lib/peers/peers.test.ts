import { randomInt } from "node:crypto";
import { once } from "node:events";
import { createServer, type RequestListener, type Server } from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startPeer } from "../../../../../scripts/compute-peer.mjs";
import { GET, POST } from "@/app/api/agent/peers/route";
import { listActivity } from "../core/activity";
import { all, closeDb } from "../core/db";
import { ownerOrRefusal } from "../core/owner";
import { secretInfo } from "../core/vault";
import { changeSettings, getSettings } from "../core/settings";
import * as web from "../models/web";
import { peerUpstream } from "./links";
import type { PeerResponse } from "./types";

vi.mock("server-only", () => ({}));
vi.mock("../core/owner", () => ({ ownerOrRefusal: vi.fn(async () => ({ name: "Ada", role: "owner" })) }));

const servers: Server[] = [];
const api = "http://switchyard.test/api/agent/peers";
const post = (body: object) => POST(new Request(api, { method: "POST", body: JSON.stringify(body) }));
const get = () => GET(new Request(api));
async function read(response: Promise<Response>): Promise<PeerResponse> {
  const result = await response;
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("no-store");
  return result.json();
}

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_DB", ":memory:");
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "disposable-peer-test");
  vi.stubEnv("SWITCHYARD_COMPUTER_MEMORY", "");
});
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.close();
    server.closeAllConnections();
  }
  closeDb();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function worker(name: string, slots = 1) {
  const model = createServer().listen(0, "127.0.0.1");
  servers.push(model);
  await once(model, "listening");
  const address = model.address();
  if (!address || typeof address === "string") throw new Error("Test listener missing");
  // Linux's automatically assigned ports can fall outside the invite range.
  for (let attempt = 0; ; attempt++) {
    const port = randomInt(49152, 65536);
    try {
      const { server, code } = await startPeer(["--name", name, "--port", String(port), "--slots", String(slots),
        "--model", "local:small", "--model-port", String(address.port)]);
      servers.push(server);
      const invite = `${port}.${code}`;
      return { server, model, invite, port, code, link: () => read(post({ action: "link", invite })) };
    } catch (error) {
      if (attempt >= 10 || !["EADDRINUSE", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
}

function intercept(server: Server, answer: RequestListener) {
  const original = server.listeners("request")[0] as RequestListener;
  server.removeAllListeners("request");
  server.on("request", (req, res) => req.url === "/sort" ? answer(req, res) : original(req, res));
}

it("requires the owner before reading the body, probing a worker, or showing any links", async () => {
  const peer = await worker("Private");
  const saw = vi.fn();
  peer.server.on("request", saw);
  for (const request of [get, () => post({ action: "link", invite: peer.invite })]) {
    vi.mocked(ownerOrRefusal).mockResolvedValueOnce(new Response(null, { status: 403 }));
    expect((await request()).status).toBe(403);
  }
  expect(saw).not.toHaveBeenCalled();
  expect(secretInfo("peers.")).toEqual([]);
});

it("accepts only high loopback port invites and never follows redirects", async () => {
  const peer = await worker("First");
  const other = await worker("Other");
  const saw = vi.fn();
  other.server.on("request", saw);
  peer.server.removeAllListeners("request");
  peer.server.on("request", (_req, res) => res.writeHead(307, { location: `http://127.0.0.1:${other.port}/pair` }).end());
  for (const invite of [`49151.${peer.code}`, `65536.${peer.code}`, `example.org:${peer.invite}`, peer.invite + "X", peer.invite.slice(1)]) {
    expect((await post({ action: "link", invite })).status).toBe(400);
  }
  expect((await post({ action: "link", invite: peer.invite })).status).toBe(409);
  expect(saw).not.toHaveBeenCalled();
});

it("shares compute while a model is unavailable and rechecks the port before use", async () => {
  const peer = await worker("Mac");
  const [{ id, modelListening }] = (await peer.link()).peers;
  expect(modelListening).toBe(true);
  await once(peer.model.close(), "close");
  expect((await read(get())).peers[0]).toMatchObject({ online: true, modelListening: false, slots: 1 });
  await expect(peerUpstream(id)).rejects.toThrow(/finish loading/);
  expect((await read(post({ action: "check" }))).check?.count).toBe(4096);
});

it("keeps tokens encrypted, blocks paused or revoked models, and revokes on unlink", async () => {
  const workerA = await worker("Laptop", 2);
  const result = await workerA.link();
  const [{ id }] = result.peers;
  expect(result.peers).toMatchObject([{ name: "Laptop", slots: 2, busy: 0, online: true, model: "local:small" }]);
  expect((await post({ action: "link", invite: workerA.invite })).status).toBe(409);
  const { url, headers } = await peerUpstream(id);
  expect(url).toBe(`http://127.0.0.1:${workerA.port}/v1`);
  expect((await web.ask(url + "/models", { headers })).status).toBe(200);
  const stored = JSON.stringify([result, await read(get()), listActivity(), all("SELECT * FROM secrets")]);
  expect(stored).not.toContain(workerA.code);
  expect(stored).not.toContain(headers.authorization.slice(7));
  const paused = await read(post({ action: "pause", id }));
  expect(paused.peers[0]).toMatchObject({ paused: true, online: false, slots: 0, model: null });
  await expect(peerUpstream(id)).rejects.toThrow(/paused/);
  expect((await post({ action: "check" })).status).toBe(409);
  await read(post({ action: "resume", id }));
  expect(await peerUpstream(id)).toMatchObject({ model: "local:small" });
  const peer = { peerId: id, model: "local:small", name: "Laptop", maxOutput: null, contextLength: 65536, vision: false, price: null };
  changeSettings("brain", { id: "peer", model: peer.model, private: true, privatePeer: id, choices: { peer } });
  expect(await read(post({ action: "unlink", id }))).toEqual({ peers: [] });
  expect(getSettings("brain")).toMatchObject({ id: null, model: null, private: true, privatePeer: null });
  expect(getSettings("brain").choices.peer).toBeUndefined();
  expect((await web.ask(url + "/models", { headers })).status).toBe(401);
  await expect(peerUpstream(id)).rejects.toThrow(/no longer linked/);
  expect(secretInfo("peers.")).toEqual([]);
  expect((await post({ action: "link", invite: workerA.invite })).status).toBe(409);
});

it("uses the Docker Desktop host alias only with the CLI's desktop flag", async () => {
  const peer = await worker("Desktop");
  const open = web.open;
  const calls = vi.spyOn(web, "open").mockImplementation((url, options) =>
    open(String(url).replace("host.docker.internal", "127.0.0.1"), options));
  vi.stubEnv("SWITCHYARD_COMPUTER_MEMORY", "17179869184");
  const { peers: [linked] } = await peer.link();
  const prefix = `http://host.docker.internal:${peer.port}`;
  expect((await peerUpstream(linked.id)).url).toBe(prefix + "/v1");
  expect(calls.mock.calls.map(([url]) => url)).toEqual([prefix + "/pair", prefix + "/status", prefix + "/status"]);
});

it("discards late status replies after a pause, for capacity and model access", async () => {
  const peer = await worker("Slow");
  const { peers: [linked] } = await peer.link();
  const handle = peer.server.listeners("request")[0] as RequestListener;
  peer.server.removeAllListeners("request");
  const pending = [];
  for (const request of [() => read(get()), () => peerUpstream(linked.id)]) {
    const received = once(peer.server, "request");
    const result = request();
    const [req, res] = await received;
    pending.push({ result, release: () => handle(req, res) });
  }
  await read(post({ action: "pause", id: linked.id }));
  const denied = expect(pending[1].result).rejects.toThrow(/paused/);
  for (const request of pending) request.release();
  await denied;
  expect(await pending[0].result).toMatchObject({ peers: [{ paused: true, online: false, slots: 0, model: null }] });
});

it("splits 2+4 across two workers, then reassigns just the disconnected part", async () => {
  const laptop = await worker("Laptop", 2);
  const desktop = await worker("Desktop", 4);
  await laptop.link();
  await desktop.link();
  const check = () => read(post({ action: "check" })).then(r => r.check);
  expect(await check()).toMatchObject({ count: 24576, shards: 6, retries: 0,
    workers: [{ name: "Laptop", shards: 2 }, { name: "Desktop", shards: 4 }] });
  let laptopCalls = 0, desktopCalls = 0;
  laptop.server.prependListener("request", req => {
    if (req.url === "/sort" && ++laptopCalls === 2) {
      req.socket.destroy();
      laptop.server.close();
    }
  });
  desktop.server.on("request", req => { if (req.url === "/sort") desktopCalls++; });
  const after = await read(post({ action: "check" }));
  expect(after.check).toMatchObject({ count: 24576, shards: 6, retries: 1, workers: [{ shards: 1 }, { shards: 5 }] });
  expect([laptopCalls, desktopCalls]).toEqual([2, 5]);
  const [offline] = after.peers;
  expect(offline).toMatchObject({ online: false, slots: 0, cpus: 0, freeBytes: 0, memoryBytes: 0, diskFreeBytes: null, model: null });
  expect((await read(post({ action: "unlink", id: offline.id }))).warning).toMatch(/Stop the worker/);
  await expect(peerUpstream(offline.id)).rejects.toThrow(/no longer linked/);
});

it("rejects sorted but substituted values, and reports failure without a healthy alternate", async () => {
  const bad = await worker("Broken");
  await bad.link();
  intercept(bad.server, (_req, res) => res.end(JSON.stringify({ values: Array(4096).fill(0) })));
  expect((await post({ action: "check" })).status).toBe(503);
  expect(listActivity()[0]).toMatchObject({ action: "peers.check", result: "failed" });
  await (await worker("Working")).link();
  expect((await read(post({ action: "check" }))).check).toMatchObject({
    count: 8192, retries: 1, workers: [{ shards: 0 }, { shards: 2 }],
  });
});
