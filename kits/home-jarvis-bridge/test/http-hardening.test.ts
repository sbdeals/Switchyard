import { spawnSync } from "node:child_process";
import { request, type OutgoingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { createHttpServer, jsonRoute, parseJSON } from "../src/http.js";
import { createApp } from "../src/server.js";

const token = "private-test-credential";
const key = { "X-API-Key": token };
const close: Array<() => Promise<void>> = [];

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  close.push(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

afterEach(async () => {
  while (close.length) await close.pop()!();
  vi.restoreAllMocks();
});

// Preserve the original request-target and duplicate fields. For incomplete
// requests require a response before the client sends the terminating chunk.
function send(base: string, path: string, headers: OutgoingHttpHeaders, method = "GET", partial?: string) {
  return new Promise<number>((resolve, reject) => {
    const req = request(base, { path, headers, method, agent: false }, res => {
      res.resume();
      res.on("end", () => {
        resolve(res.statusCode!);
        req.destroy();
      });
    });
    req.on("error", reject);
    req.setTimeout(2000, () => req.destroy(new Error("Server waited for the complete body")));
    if (partial === undefined) req.end();
    else req.write(partial);
  });
}

it("accepts one unambiguous credential and never normalizes a different target into a public or admin route", async () => {
  const base = await listen(createHttpServer({
    token, health: () => {}, routes: { "GET /api/status": () => ({}) },
  }));
  const auth = "Bearer " + token;
  for (const headers of [
    { Authorization: [auth, "Bearer other"] }, { Authorization: ["Bearer other", auth] },
    { "X-API-Key": [token, token] }, { ...key, Authorization: auth }, { ...key, Authorization: "Basic abc" },
    { "X-Forwarded-Authorization": auth }, { Authorization: "Bearer " + token + ", other" },
  ]) expect(await send(base, "/api/status", headers)).toBe(401);
  expect(await send(base, "/api/status", { Authorization: auth })).toBe(200);
  for (const path of ["/api/status/", "/api/../health", "/api/%2e%2e/health", "//api/health",
    "/health/../api/status", "/health\\..\\api/status", "http://localhost/health", "/%68ealth"]) {
    expect(await send(base, path, {}), path).toBe(401);
    expect(await send(base, path, key), path).toBe(404);
  }
  expect(await send(base, "/health", {}, "POST")).toBe(401);
});

it("checks the entire token at the size limit without truncating longer credentials", async () => {
  const full = "A".repeat(4095) + "!";
  const base = await listen(createHttpServer({
    token: full, health: () => {}, routes: { "GET /api/status": () => ({}) },
  }));
  for (const [value, status] of [
    [full, 200], [full.slice(0, -1), 401], [full.slice(0, -1) + "?", 401], [full + "!", 401],
  ] as const) {
    expect(await send(base, "/api/status", { "X-API-Key": value })).toBe(status);
    expect(await send(base, "/api/status", { Authorization: "Bearer " + value })).toBe(status);
  }
});

it("applies security headers to assets, public health, errors and protected endpoints without reflecting secrets", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const base = await listen(createHttpServer({
    token, health: () => ({ token, url: "http://internal" }),
    routes: {
      "GET /api/status": () => ({ ok: true }),
      "GET /api/fail": () => { throw Object.assign(new Error(token), { name: token }); },
    },
  }));
  for (const path of ["/", "/app.js", "/style.css", "/health", "/api/status", "/api/fail", "/api/missing"]) {
    const res = await fetch(base + path, { headers: path === "/api/missing" ? {} : key });
    expect(res.status).toBe(path === "/api/fail" ? 500 : path === "/api/missing" ? 401 : 200);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.text();
    expect(body).not.toContain(token);
    if (path === "/health") expect(JSON.parse(body)).toEqual({ ok: true });
  }
  expect(JSON.stringify(logged.mock.calls)).not.toContain(token);
});

it("rejects malformed, excessively nested or expansive JSON before handlers, including escaped prototype keys", async () => {
  const run = vi.fn(() => ({}));
  const base = await listen(createHttpServer({
    token, health: () => {}, routes: { "POST /api/input": jsonRoute(64 * 1024, run) },
  }));
  const post = (body: string | Buffer<ArrayBuffer>, headers = {}) =>
    fetch(base + "/api/input", { method: "POST", body, headers: { ...key, ...headers } });
  for (const value of [
    Buffer.from([34, 0xc0, 0xaf, 34]), '{"x":{"__pro\\u0074o__":{}}}', '{"constructor":{"prototype":{}}}',
    "[".repeat(33) + "]".repeat(33), "[" + "1,".repeat(16_384) + "2]", '{"' + "x".repeat(513) + '":true}',
  ]) expect((await post(value)).status).toBe(400);
  expect((await post("{}", { "Content-Type": "multipart/form-data; boundary=a" })).status).toBe(415);
  expect((await post("{}", { "Content-Encoding": "gzip" })).status).toBe(415);
  expect(run).not.toHaveBeenCalled();
  const valid = { text: '",\\[]{}'.repeat(20000) };
  expect(parseJSON(Buffer.from(JSON.stringify(valid)))).toEqual(valid);
});

it("bounds every write route before mutation, even for unfinished chunked bodies", async () => {
  const app = await createApp({ API_TOKEN: token });
  close.push(app.close);
  const base = await listen(app.server);
  const paths: [string, number][] = [
    ["command", 8192], ["devices/desk_plug/toggle", 2048], ["routines", 16384],
    ["routines/coffee_warmup/toggle", 2048], ["routines/coffee_warmup/run", 1024],
    ["approvals/noop/approve", 1024], ["approvals/noop/deny", 1024],
  ];
  for (const [path, limit] of paths) {
    const method = "POST";
    expect(await send(base, "/api/" + path, { ...key, "Content-Length": limit + 1 }, method, "{"), path).toBe(413);
    expect(await send(base, "/api/" + path, key, method, "é".repeat(limit / 2 + 1)), path).toBe(413);
  }
  const res = await fetch(base + "/api/routines/coffee_warmup/run", { headers: key, method: "POST", body: '{"ignored":true}' });
  expect(res.status).toBe(400);
  expect((await app.bridge.store.audit(10, null)).map(entry => entry.event)).toEqual(["mqtt.subscribe"]);
});

it("exits on startup failure without printing configuration or credentials", () => {
  const child = spawnSync(process.execPath, ["--import", "tsx", "src/main.ts"], {
    env: { PATH: process.env.PATH, API_TOKEN: token, MOSQUITTO_URL: "mqtt://user:private-value@localhost:bad" },
    timeout: 5000, encoding: "utf8",
  });
  expect(child.status).toBe(1);
  expect(child.stderr).toContain("could not start");
  expect(child.stdout + child.stderr).not.toMatch(/private-value|private-test-credential/);
});
