import { createServer, type Server } from "node:http";
import { type AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { createAI, validateAIUrl } from "../src/ai.js";
import { createHttpServer, jsonRoute, resolveToken } from "../src/http.js";
import { sendWebhook } from "../src/webhook.js";

vi.mock("node:dns", () => ({
  lookup: (host: string, _: unknown, callback: (...args: unknown[]) => void) => {
    const address = host === "metadata" ? "169.254.169.254" : "203.0.113.1";
    callback(null, [{ address, family: 4 }]);
  },
}));

const servers: Server[] = [];
async function listen(server: Server) {
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map(s => new Promise<void>(resolve => s.close(() => resolve()))));
});

it("requires an explicit API token without logging it in any environment", () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  for (const NODE_ENV of [undefined, "test", "development", "production"]) {
    for (const API_TOKEN of [undefined, "", "  ", "a\rb", "a b"]) {
      expect(() => resolveToken({ NODE_ENV, API_TOKEN })).toThrow("API_TOKEN");
    }
    expect(resolveToken({ NODE_ENV, API_TOKEN: "test-key" })).toBe("test-key");
  }
  expect(log).not.toHaveBeenCalled();
});

it("authenticates API keys and bearer tokens and caps raw input before JSON parsing", async () => {
  const base = await listen(createHttpServer({
    token: "secret", health: () => ({ ok: true }),
    routes: { "POST /api/echo": jsonRoute(4, ctx => ctx.body) },
  }));
  const post = (headers: Record<string, string>, body = "{}") =>
    fetch(base + "/api/echo", { headers, method: "POST", body });
  expect((await post({})).status).toBe(401);
  expect((await post({ Authorization: "Bearer wrong" })).status).toBe(401);
  expect((await post({ Authorization: "Bearer secret" })).status).toBe(200);
  const key = { "X-API-Key": "secret" };
  expect((await post(key)).status).toBe(200);
  expect((await post(key, "bad")).status).toBe(400);
  expect((await post(key, "12345")).status).toBe(413);
});

it("permits loopback, RFC1918, Tailscale and Docker service URLs by default", () => {
  for (const host of ["localhost", "127.0.0.1", "[::1]", "10.1.2.3", "172.16.0.1", "172.31.255.255",
    "192.168.42.11", "100.64.0.0", "100.127.255.255", "ollama", "model-1", "host.docker.internal"]) {
    expect(validateAIUrl(`http://${host}:11434`).hostname).toBe(host);
  }
});

it("rejects public destinations and malformed or credentialed URLs before making requests", () => {
  for (const host of ["172.15.0.1", "172.32.0.1", "100.63.255.255", "100.128.0.0", "8.8.8.8",
    "api.openai.com", "localhost.example.org", "[2606:4700:4700::1111]", "[::ffff:8.8.8.8]"]) {
    expect(() => createAI({ SWITCHYARD_AI_BASE_URL: `https://${host}`, AI_FALLBACK: "true" }))
      .toThrow(/LOCAL_AI_ONLY/);
  }
  for (const url of ["file:///etc/passwd", "https://key@localhost", "http://ollama?token=x"]) {
    expect(() => validateAIUrl(url)).toThrow();
  }
  expect(validateAIUrl("https://example.org/v1", false).pathname).toBe("/v1");
});

it("checks Docker DNS answers and refuses redirects", async () => {
  const ai = createAI({ SWITCHYARD_AI_BASE_URL: "http://ollama:11434" });
  await expect(ai.chat("test", "test")).rejects.toThrow(/LOCAL_AI_ONLY/);
  const requests: string[] = [];
  const base = await listen(createServer((req, res) => {
    requests.push(req.url!);
    res.writeHead(307, { location: "/unexpected" }).end();
  }));
  await expect(createAI({ SWITCHYARD_AI_BASE_URL: base }).chat("test", "test")).rejects.toThrow(/307/);
  expect(requests).toEqual(["/api/chat"]);
});

it("blocks literal, encoded and DNS-resolved metadata targets for outbound webhooks", async () => {
  for (const host of ["169.254.169.254", "0xa9fea9fe", "[::ffff:a9fe:a9fe]", "[fe80::1]", "[fd00:ec2::254]", "metadata"]) {
    await expect(sendWebhook(`http://${host}/alert`, {})).rejects.toThrow(/metadata/);
  }
  const base = await listen(createServer((_, res) => res.writeHead(302, { location: "http://metadata" }).end()));
  await expect(sendWebhook(base, {})).rejects.toThrow(/302/);
});
