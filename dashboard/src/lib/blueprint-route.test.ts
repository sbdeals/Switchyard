import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ cookie: "", fetch: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: state.cookie }) }) }));
import { sealSession } from "./session";
import { POST as generate } from "../app/api/blueprints/generate/route";
import { POST as plan } from "../app/api/blueprints/plan/route";
import { POST as apply } from "../app/api/blueprints/apply/route";
import { readReferenceEnvironment } from "./reference-environment";
import { variableValues } from "./shared-variables";

const blueprint = {
  version: 1, name: "Status", description: "Status monitor",
  databases: [{ id: "pg", name: "Data", kind: "postgres" }],
  services: [{
    id: "web", name: "Web", source: { type: "docker", image: "nginx:alpine" },
    env: { DATABASE_URL: "${{pg.DATABASE_URL}}", SIGNING_KEY: "${{secret:32}}" },
  }],
};
const project = { projectId: "p", name: "Demo", environments: [
  { environmentId: "dev", name: "staging" },
  { environmentId: "prod", name: "production", isDefault: true, applications: [{ applicationId: "web-id" }], postgres: [{ postgresId: "db-id" }] },
] };
const scope = { projectId: "p", blueprint, autoDeploy: true };
const origin = "http://dashboard.test";
const stream = { accept: "application/x-ndjson" };
function post(data: unknown, headers: Record<string, string> = {}, cookie = state.cookie) {
  return new Request(origin + "/api/blueprints", {
    method: "POST",
    headers: { origin, "content-type": "application/json", cookie: "switchyard_session=" + cookie, ...headers },
    body: typeof data === "string" ? data : JSON.stringify(data),
  });
}

let directory: string;
let dbPassword: string;
let stored: string;
let fail: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "blueprints-"));
  vi.stubEnv("SWITCHYARD_PENDING_CHANGES_DIR", directory);
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-only-blueprint-session");
  vi.stubEnv("SWITCHYARD_BLUEPRINT_LLM_URL", "");
  vi.stubGlobal("fetch", state.fetch);
  state.cookie = sealSession({ dokployCookie: "session=alice", email: "test@example.test", iat: Date.now() });
  dbPassword = stored = fail = "";
  state.fetch.mockReset().mockImplementation(async (input: string, init: RequestInit) => {
    const path = new URL(input).pathname.slice(5);
    const body = JSON.parse(String(init.body ?? "{}"));
    if (path === fail) return new Response("SENSITIVE " + init.body, { status: 500 });
    switch (path) {
      case "project.all": return Response.json([project]);
      case "environment.one": return Response.json({});
      case "postgres.create":
        dbPassword = body.databasePassword;
        return Response.json({ postgresId: "db-id" });
      case "postgres.one":
        return Response.json({ appName: "data-123", name: "Data", databasePassword: dbPassword, databaseName: "pg", databaseUser: "admin" });
      case "application.create": return Response.json({ applicationId: "web-id", appName: "web-123" });
      case "application.one": return Response.json({ applicationId: "web-id", name: "Web", appName: "web-123", env: stored });
      case "application.saveEnvironment": stored = body.env; break;
    }
    return Response.json({});
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(directory, { force: true, recursive: true });
});

describe.each([
  { name: "generate", route: generate, data: { prompt: "A web site" } },
  { name: "plan", route: plan, data: { blueprint } },
  { name: "apply", route: apply, data: scope },
])("blueprints/$name", ({ route, data }) => {
  it("rejects forged, absent and revoked sessions", async () => {
    for (const cookie of ["", "forged"]) expect((await route(post(data, {}, cookie))).status).toBe(401);
    expect(state.fetch).not.toHaveBeenCalled();
    state.fetch.mockResolvedValueOnce(new Response("SENSITIVE", { status: 401 }));
    const revoked = await route(post(data));
    expect(revoked.status).toBe(401);
    expect(await revoked.text()).not.toContain("SENSITIVE");
    expect(state.fetch).toHaveBeenCalledOnce();
  });
  it("checks same-origin evidence before reading a body or credentials", async () => {
    for (const headers of [{ origin: "https://evil.test" }, { "sec-fetch-site": "same-site" }, { "sec-fetch-site": "cross-site" }]) {
      const req = post(data, headers);
      expect((await route(req)).status).toBe(403);
      expect(req.bodyUsed).toBe(false);
    }
    const missing = post(data);
    missing.headers.delete("origin");
    expect((await route(missing)).status).toBe(403);
    expect(state.fetch).not.toHaveBeenCalled();
  });
  it("fails closed for unknown and cross-project IDs before contacting a model or creating resources", async () => {
    for (const target of [{ projectId: "other" }, { projectId: "p", environmentId: "foreign" }]) {
      const req = post({ ...data, ...target, llm: { url: "http://local.test" } });
      expect((await route(req)).status).toBe(403);
    }
    expect(state.fetch.mock.calls.every(([url]) => url.endsWith("/project.all"))).toBe(true);
  });
  it("redacts invalid JSON and fails closed if project discovery fails", async () => {
    const malformed = await route(post("{SENSITIVE"));
    expect(malformed.status).toBe(400);
    expect(await malformed.text()).not.toContain("SENSITIVE");
    state.fetch.mockResolvedValueOnce(Response.json(null));
    expect((await route(post(data))).status).toBe(503);
  });
});

it("generates and replans a reusable template without any writes", async () => {
  const res = await generate(post({ prompt: "Home Jarvis, MQTT and Plex" }));
  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  const initial = await res.json();
  expect(initial.plan.missingInputs).toContain("OLLAMA_BASE_URL");
  const updated = await plan(post({ blueprint: initial.yaml, inputs: { OLLAMA_BASE_URL: "http://mac.local:11434" } }));
  expect((await updated.json()).plan.readyToDeploy).toBe(true);
  expect((await plan(post(initial.yaml, { "content-type": "application/yaml" }))).status).toBe(200);
  expect((await plan(post({ blueprint }, { "content-type": "text/plain" }))).status).toBe(200);
  expect(state.fetch.mock.calls.every(([url]) => url.endsWith("/project.all"))).toBe(true);
});

it("validates the entire plan before opening a stream or writing anything", async () => {
  for (const data of [{ ...scope, autoDeploy: "false" }, { ...scope, blueprint: { ...blueprint, version: 2 } },
    { ...scope, blueprint: { ...blueprint, inputs: [{ key: "KEY", label: "Key", type: "secret", required: true }] } }]) {
    const result = await apply(post(data, stream));
    expect(result.status).toBe(400);
    expect((await result.json()).errors[0]).toMatchObject({ path: expect.any(String), message: expect.any(String) });
  }
  expect(state.fetch.mock.calls.every(([url]) => url.endsWith("/project.all"))).toBe(true);
});

it("uses the session for every call, including re-resolving editable references at deploy time", async () => {
  const response = await apply(post(scope));
  const result = await response.json();
  expect(result.ok, result.error).toBe(true);
  expect(result.positions["web-id"].x).toBeGreaterThan(result.positions["db-id"].x);
  for (const [url, init] of state.fetch.mock.calls) {
    expect(init.headers.Cookie).toBe("session=alice");
    if (url.endsWith(".create")) expect(JSON.parse(init.body).environmentId).toBe("prod");
    if (init.method === "POST") expect(init.redirect).toBe("error");
  }
  expect(dbPassword).toHaveLength(64);
  expect(readReferenceEnvironment(stored)).toContain("${{data-123.DATABASE_URL}}");
  expect(variableValues(stored).DATABASE_URL).toContain(dbPassword);
  expect(JSON.stringify(result)).not.toContain(dbPassword);
  expect(JSON.stringify(result)).not.toContain(variableValues(stored).SIGNING_KEY);
  expect(state.fetch.mock.calls.at(-1)![0]).toMatch(/application.deploy$/);
});

it("returns 403 if Dokploy refuses creation despite a readable project", async () => {
  state.fetch.mockResolvedValueOnce(Response.json([project])).mockResolvedValueOnce(new Response("SENSITIVE", { status: 403 }));
  const response = await apply(post(scope));
  expect(response.status).toBe(403);
  expect(await response.text()).not.toContain("SENSITIVE");
  expect(state.fetch).toHaveBeenCalledTimes(2);
});

it.each([true, false])("reports sanitized partial failure and manual recovery (stream %s)", async (streaming) => {
  fail = "application.saveEnvironment";
  const response = await apply(post(scope, streaming ? stream : {}));
  expect(response.status).toBe(streaming ? 200 : 502);
  const text = await response.text();
  const events = text.trim().split("\n").map((line) => JSON.parse(line));
  if (streaming) expect(events[0]).toMatchObject({ type: "step", step: { action: "create", status: "running" } });
  const result = streaming ? events.at(-1).result : events[0];
  expect(result.ok).toBe(false);
  expect(result.steps.at(-1)).toMatchObject({ action: "env", status: "failed" });
  expect(result.created).toHaveLength(2);
  expect(result.rollback.join()).toMatch(/web-id.*db-id/);
  expect(text).not.toContain("SENSITIVE");
  expect(text).not.toContain(dbPassword);
  expect(state.fetch.mock.calls.some(([url]) => /\.(deploy|delete|remove)$/.test(url))).toBe(false);
});
