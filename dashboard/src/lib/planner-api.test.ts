import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unstable_doesMiddlewareMatch as runsFor } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { config, proxy } from "../proxy";
import { POST as analyze } from "../app/api/fleet/analyze/route";
import { POST as importPlan } from "../app/api/migrations/import/route";
import { POST as playbook } from "../app/api/migrations/playbook/route";
import { sampleFleet } from "./fleet-mesh";
import { sampleProfile } from "./migrations/playbook";
import { migrationSamples } from "./migrations/samples";
import { sealSession, SESSION_COOKIE, SESSION_MAX_AGE } from "./session";

vi.mock("server-only", () => ({}));

// Keep the actual proxy, session verification, route handlers and parsers in
// the loop. The only expected outbound request is the Dokploy session check.
const upstream = vi.fn();
const origin = "https://dashboard.test";
const canary = "never-return-this-canary";
const routes = [
  { path: "/api/fleet/analyze", post: analyze, body: { plan: sampleFleet() } },
  { path: "/api/migrations/import", post: importPlan, body: migrationSamples.render },
  { path: "/api/migrations/playbook", post: playbook, body: { profile: sampleProfile } },
];

function token(user = "alice", iat = Date.now()) {
  return sealSession({ dokployCookie: `dokploy=${user}`, email: `${user}@example.test`, iat });
}

function request(path: string, body: BodyInit, session = token()) {
  const init = {
    method: "POST",
    headers: { origin, "content-type": "application/json", cookie: `${SESSION_COOKIE}=${session}` },
    body, duplex: "half",
  };
  return new Request(origin + path, init);
}

async function expectError(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toContain("no-store");
  const data = await response.json();
  expect(data).toMatchObject({ error: expect.any(String) });
  expect(JSON.stringify(data)).not.toContain(canary);
}

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "planner-api-test-key");
  vi.stubGlobal("fetch", upstream);
  upstream.mockReset().mockImplementation(async () => Response.json([]));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe.each(routes)("$path", ({ path, post, body }) => {
  const payload = JSON.stringify(body);
  const gate = (req: Request) => proxy(new NextRequest(req.url, { method: "POST", headers: req.headers }));

  it("requires a session at the proxy even with action and bearer headers", () => {
    expect(runsFor({ config, url: path })).toBe(true);
    const req = request(path, payload);
    req.headers.delete("cookie");
    req.headers.set("authorization", "Bearer test-token");
    req.headers.set("next-action", "test-action");
    expect(gate(req).status).toBe(401);
  });

  it("rejects cross-origin, cross-site and missing origin signals at both gates", async () => {
    for (const signal of ["foreign", "cross-site", "missing"]) {
      const req = request(path, payload);
      if (signal === "foreign") req.headers.set("origin", "https://other.test");
      if (signal === "cross-site") req.headers.set("sec-fetch-site", signal);
      if (signal === "missing") req.headers.delete("origin");
      expect(gate(req).status).toBe(403);
      await expectError(await post(req), 403);
      expect(req.bodyUsed).toBe(false);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it("rejects missing, forged and expired sessions before processing any input", async () => {
    for (const session of ["", "forged", token("alice", Date.now() - SESSION_MAX_AGE * 1000)]) {
      const req = request(path, canary, session);
      if (!session) req.headers.delete("cookie");
      await expectError(await post(req), 401);
      expect(req.bodyUsed).toBe(false);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it("uses only the requesting account and works without any live projects", async () => {
    for (const user of ["alice", "bob"]) {
      const req = request(path, payload, token(user));
      expect(gate(req).headers.get("x-middleware-next")).toBe("1");
      const response = await post(req);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(await response.text()).not.toContain("dokploy=");
      expect(upstream).toHaveBeenCalledTimes(1);
      const [url, init] = upstream.mock.calls[0];
      expect(url).toMatch(/\/api\/project\.all$/);
      expect(init.method).toBe("GET");
      expect(new Headers(init.headers).get("cookie")).toBe(`dokploy=${user}`);
      upstream.mockClear();
    }
  });

  it("rechecks revocation, permissions and upstream health on every request", async () => {
    const session = token();
    expect((await post(request(path, payload, session))).status).toBe(200);
    upstream
      .mockResolvedValueOnce(new Response(canary, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ code: "DENIED", detail: canary }, { status: 401 }))
      .mockResolvedValueOnce(new Response(canary, { status: 403 }))
      .mockResolvedValueOnce(Response.json([{ environments: canary }]))
      .mockRejectedValueOnce(new Error(canary));
    for (const status of [401, 403, 403, 503, 503]) {
      const req = request(path, canary, session);
      await expectError(await post(req), status);
      expect(req.bodyUsed).toBe(false);
    }
  });

  it("rejects caller-supplied selectors and prototype keys", async () => {
    for (const key of ["projectId", "user", "__proto__"]) {
      await expectError(await post(request(path, JSON.stringify({ ...body, [key]: canary }))), 400);
    }
  });

  it("rejects unsupported media and malformed JSON without reflecting input", async () => {
    const plain = request(path, payload);
    plain.headers.set("content-type", "text/plain");
    await expectError(await post(plain), 415);
    const compressed = request(path, payload);
    compressed.headers.set("content-encoding", "gzip");
    await expectError(await post(compressed), 415);
    await expectError(await post(request(path, `{"${canary}":`)), 400);
  });

  it("limits both declared and streamed bytes and stops reading on overflow", async () => {
    const oversized = request(path, payload);
    oversized.headers.set("content-length", String(256 * 1024 + 1));
    await expectError(await post(oversized), 413);
    expect(oversized.bodyUsed).toBe(false);
    const cancel = vi.fn();
    const chunked = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(256 * 1024));
        controller.enqueue(new Uint8Array([1]));
      },
      cancel,
    });
    await expectError(await post(request(path, chunked)), 413);
    expect(cancel).toHaveBeenCalledOnce();
  });
});

it("withholds tunnel and policy exports when a fleet has critical findings", async () => {
  const response = await analyze(request("/api/fleet/analyze", JSON.stringify({ plan: sampleFleet("unsafe") })));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    configs: null, findings: expect.arrayContaining([expect.objectContaining({ severity: "critical" })]),
  });
});

it("returns only variable metadata, including for credentials embedded in connection URLs", async () => {
  const content = `services:\n  web:\n    image: nginx\n    environment:\n      DATABASE_URL: postgres://user:${canary}@db/app`;
  const response = await importPlan(request("/api/migrations/import", JSON.stringify({ filename: "compose.yaml", content })));
  expect(response.status).toBe(200);
  const plan = await response.json();
  expect(plan).toMatchObject({ provider: "compose", environment: [{ name: "DATABASE_URL", secret: true }] });
  expect(JSON.stringify(plan)).not.toContain(canary);
});

it("enforces the smaller config byte budget and hides YAML parser excerpts", async () => {
  for (const [content, status] of [[`services: [${canary}`, 400], ["é".repeat(32769), 413]] as const) {
    const response = await importPlan(request("/api/migrations/import", JSON.stringify({ filename: "render.yaml", content })));
    await expectError(response, status);
  }
});

it("accepts split UTF-8 sequences but refuses lossy decoding of an otherwise valid upload", async () => {
  const bytes = Buffer.from(JSON.stringify({ ...migrationSamples.render, content: "# é\n" + migrationSamples.render.content }));
  const split = bytes.indexOf("é") + 1;
  const upload = () => importPlan(request("/api/migrations/import", new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, split));
      controller.enqueue(bytes.subarray(split));
      controller.close();
    },
  })));
  expect((await upload()).status).toBe(200);
  bytes[split] = 0xff;
  await expectError(await upload(), 400);
});

it("returns a dry-run playbook and rejects executable additions to a profile", async () => {
  const run = (profile: unknown) => playbook(request("/api/migrations/playbook", JSON.stringify({ profile })));
  expect(await (await run(sampleProfile)).json()).toMatchObject({
    dryRun: true, profile: sampleProfile, rollback: expect.arrayContaining([expect.any(String)]),
  });
  await expectError(await run({ ...sampleProfile, commands: [canary] }), 400);
});
