import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ cookie: "", fetch: vi.fn(), model: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("./ai-http", async (load) => ({ ...await load<typeof import("./ai-http")>(), requestAi: state.model }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: state.cookie }) }) }));
import { editAiNode, readAiNodes, updateAiNodes } from "./ai-node-store";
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
  vi.stubEnv("SWITCHYARD_AI_NODES_DIR", join(directory, "ai-nodes"));
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-only-blueprint-session");
  vi.stubEnv("SWITCHYARD_BLUEPRINT_LLM_URL", "");
  vi.stubGlobal("fetch", state.fetch);
  state.cookie = sealSession({ dokployCookie: "session=alice", email: "test@example.test", iat: Date.now() });
  dbPassword = stored = fail = "";
  state.model.mockReset();
  state.fetch.mockReset().mockImplementation(async (input: string, init: RequestInit) => {
    const path = new URL(input).pathname.slice(5);
    const body = JSON.parse(String(init.body ?? "{}"));
    if (path === fail) return new Response("SENSITIVE " + init.body, { status: 500 });
    switch (path) {
      case "project.all": {
        // The first discovery precedes both creates. The reference resolver
        // later re-reads the workspace to find the newly created services.
        if (dbPassword) return Response.json([project]);
        return Response.json([{ ...project, environments: project.environments.map((env) => ({
          ...env, applications: [], postgres: [],
        })) }]);
      }
      case "user.get": return Response.json({ role: "editor" });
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
    const invalid: Record<string, string>[] = [
      { origin: "https://evil.test" }, { "sec-fetch-site": "same-site" }, { "sec-fetch-site": "cross-site" },
      { origin: "https://evil.test", "sec-fetch-site": "same-origin" },
    ];
    for (const headers of invalid) {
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
  it("denies unknown roles, including incomplete user responses", async () => {
    state.fetch.mockResolvedValueOnce(Response.json([project])).mockResolvedValueOnce(Response.json({}));
    expect((await route(post(data))).status).toBe(403);
    expect(state.fetch).toHaveBeenCalledTimes(2);
  });
});

it.each(["viewer", "member", "unknown"])("blocks %s before opening a stream, provisioning or contacting a model", async (role) => {
  const allowRead = () => state.fetch.mockResolvedValueOnce(Response.json([project]))
    .mockResolvedValueOnce(Response.json({ role }));
  for (const headers of [{}, stream]) {
    allowRead();
    expect((await apply(post(scope, headers))).status).toBe(403);
  }
  vi.stubEnv("SWITCHYARD_BLUEPRINT_LLM_URL", "https://generator.test");
  for (const llm of [undefined, { url: "https://caller.test" }]) {
    allowRead();
    expect((await generate(post({ prompt: "A site", llm }))).status).toBe(403);
  }
  expect(state.model).not.toHaveBeenCalled();
  expect(state.fetch.mock.calls.every(([url]) => /\/(project.all|user.get)$/.test(url))).toBe(true);
});

it("preserves read-only offline planning and generation", async () => {
  state.fetch.mockResolvedValueOnce(Response.json([project])).mockResolvedValueOnce(Response.json({ role: "viewer" }))
    .mockResolvedValueOnce(Response.json([project])).mockResolvedValueOnce(Response.json({ role: "member" }));
  for (const response of [await plan(post({ blueprint })), await generate(post({ prompt: "A site" }))]) {
    expect(response.status).toBe(200);
    expect((await response.json()).canApply).toBe(false);
  }
  expect(state.model).not.toHaveBeenCalled();
});

it("rejects ambiguous destinations and misspelled scope fields before falling through to defaults", async () => {
  state.fetch.mockResolvedValueOnce(Response.json([project, { ...project, projectId: "second" }]));
  expect((await apply(post(scope))).status).toBe(403);
  expect((await apply(post({ ...scope, enviromentId: "dev" }))).status).toBe(400);
  expect(state.fetch.mock.calls.every(([url]) => url.endsWith("/project.all"))).toBe(true);
});

it("rejects conflicting project or organization ownership before provisioning", async () => {
  const moved = { ...project, environments: [{ ...project.environments[1], projectId: "foreign" }] };
  state.fetch.mockResolvedValueOnce(Response.json([moved]));
  expect((await apply(post(scope, stream))).status).toBe(403);
  state.fetch.mockResolvedValueOnce(Response.json([{ ...project, organizationId: "other" }]))
    .mockResolvedValueOnce(Response.json({ role: "owner", organizationId: "org" }));
  expect((await apply(post(scope, stream))).status).toBe(403);
  expect(state.fetch.mock.calls.every(([url]) => /\/(project.all|user.get)$/.test(url))).toBe(true);
});

it.each([true, false])("binds all writes to the verified request if the ambient cookie differs (stream %s)", async (streaming) => {
  const request = post(scope, streaming ? stream : {});
  state.cookie = sealSession({ dokployCookie: "session=bob", email: "bob@example.test" });
  const response = await apply(request);
  expect(await response.text()).toContain('"ok":true');
  expect(state.fetch.mock.calls.some(([url]) => url.endsWith("application.deploy"))).toBe(true);
  for (const [, init] of state.fetch.mock.calls) expect(init.headers.Cookie).toBe("session=alice");
});

it("limits incoming bodies by bytes before parsing multibyte JSON", async () => {
  const response = await plan(post({ blueprint: "é".repeat(500_000) }));
  expect(response.status).toBe(400);
  expect((await response.json()).error).toContain("too large");
});

it("generates and replans a reusable template without any writes", async () => {
  const res = await generate(post({ prompt: "Home Jarvis, MQTT and Plex" }));
  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  const initial = await res.json();
  expect(initial.canApply).toBe(true);
  expect(initial.plan.missingInputs).toContain("OLLAMA_BASE_URL");
  const updated = await plan(post({ blueprint: initial.yaml, inputs: { OLLAMA_BASE_URL: "http://mac.local:11434" } }));
  expect((await updated.json()).plan.readyToDeploy).toBe(true);
  expect((await plan(post(initial.yaml, { "content-type": "application/yaml" }))).status).toBe(200);
  expect((await plan(post({ blueprint }, { "content-type": "text/plain" }))).status).toBe(200);
  expect(state.fetch.mock.calls.every(([url]) => /\/(project.all|user.get)$/.test(url))).toBe(true);
});

it("validates the entire plan before opening a stream or writing anything", async () => {
  for (const data of [{ ...scope, autoDeploy: "false" }, { ...scope, blueprint: { ...blueprint, version: 2 } },
    { ...scope, blueprint: { ...blueprint, inputs: [{ key: "KEY", label: "Key", type: "secret", required: true }] } }]) {
    const result = await apply(post(data, stream));
    expect(result.status).toBe(400);
    expect((await result.json()).errors[0]).toMatchObject({ path: expect.any(String), message: expect.any(String) });
  }
  expect(state.fetch.mock.calls.every(([url]) => /\/(project.all|user.get)$/.test(url))).toBe(true);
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
  state.fetch.mockResolvedValueOnce(Response.json([project])).mockResolvedValueOnce(Response.json({ role: "editor" }))
    .mockResolvedValueOnce(new Response("SENSITIVE", { status: 403 }));
  const response = await apply(post(scope));
  expect(response.status).toBe(403);
  expect(await response.text()).not.toContain("SENSITIVE");
  expect(state.fetch).toHaveBeenCalledTimes(3);
});

it.each([true, false])("stops on a create reply naming an existing service (stream %s)", async (streaming) => {
  state.fetch.mockResolvedValueOnce(Response.json([project]));
  const response = await apply(post(scope, streaming ? stream : {}));
  const text = await response.text();
  const last = JSON.parse(text.trim().split("\n").at(-1)!);
  expect(streaming ? last.result : last).toMatchObject({ ok: false, created: [] });
  expect(text).not.toContain("db-id");
  expect(state.fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    "/api/project.all", "/api/user.get", "/api/postgres.create",
  ]);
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

describe("blueprint AI node bindings", () => {
  function modelReply(data: unknown) {
    const body = Buffer.from(JSON.stringify({ choices: [{ message: { content: JSON.stringify(data) } }] }));
    return Object.assign(Readable.from([body]), { statusCode: 200, headers: {} });
  }
  const target = { projectId: "p", environmentId: "prod" };
  const endpoint = "http://private-mini.local:11434";
  const model = "llama3.3:70b";
  const secret = "sk-secret-saved-on-server";
  const imported = {
    ...blueprint,
    inputs: [
      { type: "url", key: "OLLAMA_BASE_URL", label: "Endpoint", required: true },
      { type: "string", key: "AI_MODEL", label: "Model", required: true },
    ],
    services: [{
      ...blueprint.services[0], env: { OLLAMA_BASE_URL: "${{input.OLLAMA_BASE_URL}}", AI_MODEL: "${{input.AI_MODEL}}" },
    }],
  };
  async function saveNode(providerType = "ollama") {
    const record = editAiNode(target, {
      name: "Mac mini", providerType, endpointUrl: endpoint + "/v1", defaultModel: model, apiKey: secret,
    });
    await updateAiNodes(target, (records) => records.push(record));
    return { selection: { ...target, aiNodeId: record.node.id }, sealed: record.sealedKey! };
  }

  it.each([
    ["ollama", "OLLAMA_BASE_URL", endpoint],
    ["vllm", "OPENAI_API_BASE_URL", endpoint + "/v1"],
    ["openai-compatible", "OPENAI_API_BASE_URL", endpoint + "/v1"],
  ])("plans a generated stack with the stored %s base and model, keeping exports portable", async (provider, key, base) => {
    const { selection, sealed } = await saveNode(provider);
    const response = await generate(post({ ...selection, prompt: "An API and a worker" }));
    expect(response.status).toBe(200);
    const preview = await response.json();
    expect(preview.canApply).toBe(true);
    expect(preview.aiInputs).toEqual({ [key]: base, AI_MODEL: model });
    expect(preview.plan.missingInputs).toEqual([]);
    expect(preview.plan.resources).toContainEqual(expect.objectContaining({
      id: "local-ai", env: expect.arrayContaining([
        { key, value: base, secret: false }, { key: "SWITCHYARD_AI_MODEL", value: model, secret: false },
      ]),
    }));
    expect(preview.yaml).not.toContain(endpoint);
    expect(preview.yaml).not.toContain(model);
    const replan = await plan(post({ ...selection, blueprint: preview.yaml, inputs: preview.aiInputs }));
    expect((await replan.json()).plan).toEqual(preview.plan);
    const serialized = JSON.stringify([preview, state.fetch.mock.calls]);
    expect(serialized).not.toContain(sealed);
    expect(serialized).not.toContain(secret);
    expect(state.fetch.mock.calls.every(([url]) => /\/(project.all|user.get)$/.test(url))).toBe(true);
    expect((await readAiNodes(target))[0].node.connectedServiceIds).toEqual([]);
  });

  it("does not share node settings with a separate generator and falls back if its output omits the AI wiring", async () => {
    const { selection, sealed } = await saveNode();
    state.fetch.mockResolvedValueOnce(Response.json([project])).mockResolvedValueOnce(Response.json({ role: "admin" }));
    state.model.mockResolvedValueOnce(modelReply(blueprint));
    const response = await generate(post({ ...selection, prompt: "Home Jarvis", llm: { url: "https://generator.test/v1" } }));
    const preview = await response.json();
    expect(preview.aiInputs).toEqual({ OLLAMA_BASE_URL: endpoint, AI_MODEL: model });
    expect(preview.plan.warnings.join()).toContain("built-in composer");
    const request = JSON.stringify(state.model.mock.calls[0]);
    expect(request).toContain("generator.test");
    for (const privateValue of [endpoint, model, selection.aiNodeId, sealed, secret]) expect(request).not.toContain(privateValue);
  });

  it("uses a generator's compatible connector and preserves its template placeholders", async () => {
    const { selection } = await saveNode();
    state.fetch.mockResolvedValueOnce(Response.json([project])).mockResolvedValueOnce(Response.json({ role: "owner" }));
    state.model.mockResolvedValueOnce(modelReply(imported));
    const response = await generate(post({ ...selection, prompt: "A dashboard", llm: { url: "https://generator.test" } }));
    const preview = await response.json();
    expect(preview.blueprint.name).toBe(imported.name);
    expect(preview.yaml).toContain("${{input.OLLAMA_BASE_URL}}");
    expect(preview.aiInputs).toEqual({ OLLAMA_BASE_URL: endpoint, AI_MODEL: model });
    expect(preview.plan.readyToDeploy).toBe(true);
  });

  it("binds an Anthropic import to the root without treating it as an OpenAI connector", async () => {
    const { selection } = await saveNode("anthropic-compatible");
    expect((await generate(post({ ...selection, prompt: "An assistant" }))).status).toBe(400);
    const source = JSON.stringify(imported).replaceAll("OLLAMA_BASE_URL", "ANTHROPIC_BASE_URL");
    const preview = await (await plan(post({ ...selection, blueprint: source }))).json();
    expect(preview.aiInputs).toEqual({ ANTHROPIC_BASE_URL: endpoint, AI_MODEL: model });
    expect(preview.plan.readyToDeploy).toBe(true);
  });

  it.each([true, false])("applies an imported blueprint and records only the created service (stream %s)", async (streaming) => {
    const { selection, sealed } = await saveNode();
    const preview = await (await plan(post({ ...selection, blueprint: imported }))).json();
    expect(preview.aiInputs).toEqual({ OLLAMA_BASE_URL: endpoint, AI_MODEL: model });
    const response = await apply(post({ ...selection, blueprint: preview.blueprint, inputs: preview.aiInputs }, streaming ? stream : {}));
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('"ok":true');
    expect(variableValues(stored)).toMatchObject(preview.aiInputs);
    expect((await readAiNodes(target))[0].node.connectedServiceIds).toEqual(["web-id"]);
    for (const value of [sealed, secret]) expect(JSON.stringify([body, preview, stored])).not.toContain(value);
  });

  it("rejects out-of-scope nodes, read-only users, incompatible inputs and stale or forged endpoints before provisioning", async () => {
    const { selection } = await saveNode();
    const payload = { ...selection, blueprint: imported };
    expect((await plan(post({ ...payload, environmentId: "dev" }))).status).toBe(404);
    expect((await plan(post({ ...payload, projectId: "other" }))).status).toBe(403);
    expect((await plan(post({ ...payload, environmentId: undefined }))).status).toBe(403);
    expect((await plan(post({ ...selection, blueprint }))).status).toBe(400);
    const { aiInputs } = await (await plan(post(payload))).json();
    state.fetch.mockResolvedValueOnce(Response.json([project])).mockResolvedValueOnce(Response.json({ role: "viewer" }));
    expect((await apply(post({ ...payload, inputs: aiInputs }))).status).toBe(403);
    const forged = { ...aiInputs, OLLAMA_BASE_URL: "http://other.test" };
    expect((await apply(post({ ...payload, inputs: forged }, stream))).status).toBe(400);
    await updateAiNodes(target, (records) => { records[0] = editAiNode(target, { defaultModel: "updated" }, records[0]); });
    expect((await apply(post({ ...payload, inputs: aiInputs }))).status).toBe(400);
    expect(state.fetch.mock.calls.every(([url]) => /\/(project.all|user.get)$/.test(url))).toBe(true);
  });

  it("leaves the canvas unlinked after a failed write", async () => {
    const { selection } = await saveNode();
    fail = "application.saveEnvironment";
    const response = await apply(post({ ...selection, blueprint: imported, inputs: { OLLAMA_BASE_URL: endpoint, AI_MODEL: model } }));
    expect(response.status).toBe(502);
    expect((await readAiNodes(target))[0].node.connectedServiceIds).toEqual([]);
  });
});
