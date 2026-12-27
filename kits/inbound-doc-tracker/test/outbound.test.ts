import { createServer, globalAgent, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { createAI, validateAIUrl } from "../src/ai.js";
import { destination, postJSON } from "../src/network.js";
import { Alerts } from "../src/alerts.js";
import { MemoryStore } from "../src/store.js";
import { sendWebhook } from "../src/webhook.js";

const answers = vi.hoisted(() => vi.fn<() => string[]>());
vi.mock("node:dns", () => ({
  lookup: (_: string, __: unknown, done: (...args: unknown[]) => void) =>
    queueMicrotask(() => done(null, answers().map(address => ({ address, family: address.includes(":") ? 6 : 4 }))))
}));

const servers: Server[] = [];
async function listen(server: Server) {
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

afterEach(async () => {
  answers.mockReset();
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  })));
});

it("rejects ambiguous URLs, mapped destinations and metadata even outside local AI mode", async () => {
  for (const url of ["http://@localhost", "http://:@localhost", "http:localhost", "http://local\nhost",
    "http://localhost\\@evil/", "http://localhost#", "http://[::ffff:169.254.169.254]", "http://100.100.100.200",
    "http://[fd00:ec2::254]", "http://168.63.129.16", "http://[64:ff9b::a9fe:a9fe]", "http://[ff02::1]"]) {
    expect(() => destination(url, false), url).toThrow();
  }
  for (const host of ["[::ffff:10.0.0.1]", "[::ffff:8.8.8.8]", "0x8080808"]) {
    expect(() => validateAIUrl(`https://${host}/v1`)).toThrow(/LOCAL_AI_ONLY/);
  }
  const url = validateAIUrl("http://localhost");
  url.hostname = "169.254.169.254";
  await expect(postJSON(url, "{}", {}, false, 1000)).rejects.toThrow(/metadata/);
});

it("uses a direct socket with one checked DNS lookup per request, including mixed and empty answers", async () => {
  const proxy = vi.spyOn(globalAgent, "createConnection");
  const hits: string[] = [];
  const base = await listen(createServer((req, res) => {
    hits.push(req.url!);
    res.end(JSON.stringify({ message: { content: "{}" } }));
  }));
  const ai = createAI({ SWITCHYARD_AI_BASE_URL: base.replace("127.0.0.1", "ollama") });
  answers.mockReturnValueOnce(["127.0.0.1"])
    .mockReturnValueOnce(["127.0.0.1", "::ffff:8.8.8.8"])
    .mockReturnValueOnce([]);
  await expect(ai.chat("", "")).resolves.toEqual({});
  await expect(ai.chat("", "")).rejects.toThrow(/LOCAL_AI_ONLY/);
  await expect(ai.chat("", "")).rejects.toThrow(/DNS/);
  expect(hits).toEqual(["/api/chat"]);
  expect(answers).toHaveBeenCalledTimes(3);
  expect(proxy).not.toHaveBeenCalled();
});

it("caps both declared and streaming response bytes and aborts a stalled body or upgrade", async () => {
  const base = await listen(createServer((req, res) => {
    if (req.url === "/declared") res.writeHead(200, { "Content-Length": "1048577" }).flushHeaders();
    if (req.url === "/stream") res.write(Buffer.alloc(1048577));
    if (req.url === "/slow") res.write("prefix");
    if (req.url === "/upgrade") res.writeHead(101, { Connection: "Upgrade", Upgrade: "example" }).end();
  }));
  const post = (path: string, timeout = 1500) => postJSON(new URL(base + path), "{}", {}, false, timeout);
  await expect(post("/declared")).rejects.toThrow(/1 MiB/);
  await expect(post("/stream")).rejects.toThrow(/1 MiB/);
  await expect(post("/slow", 100)).rejects.toThrow(/unavailable/);
  await expect(post("/upgrade")).rejects.toThrow(/upgrade/);
});

it("rejects invalid authorization header values and prevents model errors or outputs reflecting a secret", async () => {
  expect(() => createAI({ SWITCHYARD_AI_API_KEY: "key\r\nHeader: injected" })).toThrow("Invalid service token");
  const replies = [
    "not-json-key-secret",
    JSON.stringify({ message: { content: 'not-json-key-secret' } }),
    JSON.stringify({ message: { content: '{"summary":"Bearer key-\\u0073ecret"}' } }),
    JSON.stringify({ message: { content: '{"__proto__":{"x":1}}' } })
  ];
  const base = await listen(createServer((_, res) => res.end(replies.shift())));
  const ai = createAI({ SWITCHYARD_AI_BASE_URL: base, SWITCHYARD_AI_API_KEY: "key-secret" });
  for (let i = 0; i < 4; i++) await expect(ai.chat("", "")).rejects.toThrow(/^Invalid service response$/);
});

it("protects alert delivery on startup and at the socket, even with redirects or oversized responses", async () => {
  expect(() => new Alerts(new MemoryStore(), { ALERT_WEBHOOK_SECRET: "   " })).toThrow("ALERT_WEBHOOK_SECRET");
  const hits: string[] = [];
  const base = await listen(createServer((req, res) => {
    hits.push(req.url!);
    if (req.url === "/redirect") res.writeHead(307, { Location: "/other" }).end();
    else res.write(Buffer.alloc(1048577));
  }));
  answers.mockReturnValueOnce(["127.0.0.1", "::ffff:169.254.169.254"]);
  await expect(sendWebhook(base.replace("127.0.0.1", "receiver"), {})).rejects.toThrow(/metadata/);
  await expect(sendWebhook(base + "/redirect", {})).rejects.toThrow(/307/);
  await expect(sendWebhook(base + "/big", {})).rejects.toThrow(/1 MiB/);
  expect(hits).toEqual(["/redirect", "/big"]);
});
