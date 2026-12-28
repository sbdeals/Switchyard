import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as list, POST as create } from "../app/api/ai-nodes/route";
import { GET as get, PATCH as patch, DELETE as remove } from "../app/api/ai-nodes/[id]/route";
import { POST as probe } from "../app/api/ai-nodes/[id]/probe/route";
import { POST as wire } from "../app/api/ai-nodes/[id]/wire/route";
import type { AiNode, AiProbe } from "./ai-node";
import { probeAiNode } from "./ai-probe";
import { readPendingChanges } from "./pending-changes-server";
import { sealSession, SESSION_COOKIE, SESSION_MAX_AGE } from "./session";
import { variableValues } from "./shared-variables";

const session = vi.hoisted(() => ({ token: "" }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: session.token }) }) }));
vi.mock("./docker", () => ({}));
vi.mock("./ai-probe", () => ({ probeAiNode: vi.fn() }));

const origin = "https://dashboard.test";
const scope = "?projectId=p&environmentId=prod";
const stage = "?projectId=p&environmentId=stage";
const other = "?projectId=other&environmentId=dev";
const identity = { dokployCookie: "dokploy=caller", email: "member@example.test" };
const config = {
  name: "Mac mini", providerType: "ollama", endpointUrl: "http://host.docker.internal:11434",
  defaultModel: "llama3.3:70b", fallbackModel: "qwen2.5-coder:32b", apiKey: "sk-hidden-key",
};
const result: AiProbe = {
  status: "online", reachable: true, latencyMs: 42, models: [config.defaultModel], checkedAt: "2026-01-02T00:00:00Z",
};
const privateData = /sk-hidden-key|sk-replaced-key|dokploy=caller|private-value|"apiKey"|"sealedKey"|switchyard-ai-key:/;

function mockDokploy() {
  const prod = {
    environmentId: "prod", applications: [{ applicationId: "app" }], compose: [{ composeId: "stack" }],
    postgres: [{ postgresId: "db" }],
  };
  const tree = [
    { projectId: "p", environments: [prod, { environmentId: "stage", applications: [{ applicationId: "staging" }] }] },
    { projectId: "other", environments: [{ environmentId: "dev", applications: [{ applicationId: "foreign" }] }] },
  ];
  const app = {
    applicationId: "app", environmentId: "prod", env: "TOKEN=private-value\nSWITCHYARD_AI_MODEL=old",
    buildArgs: "", buildSecrets: "DEPLOY_TOKEN=private-value", createEnvFile: true,
  };
  const stack = { composeId: "stack", environmentId: "prod", env: "TOKEN=private-value" };
  const state = { prod, tree, app, stack, role: "admin" as unknown, saveError: 0, writes: 0 };
  vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit) => {
    expect(new Headers(init.headers).get("cookie")).toBe(identity.dokployCookie);
    expect(init.redirect).toBe("error");
    const url = new URL(input);
    switch (url.pathname) {
      case "/api/project.all": return Response.json(state.tree);
      case "/api/user.get": return Response.json({ role: state.role });
      case "/api/environment.one": return Response.json({ ...prod, env: "" });
      case "/api/application.one": return Response.json(app);
      case "/api/compose.one": return Response.json(stack);
      case "/api/application.saveEnvironment":
      case "/api/compose.saveEnvironment": {
        if (state.saveError) return new Response(String(init.body), { status: state.saveError });
        const detail = url.pathname.startsWith("/api/application") ? app : stack;
        detail.env = JSON.parse(String(init.body)).env;
        state.writes++;
        return Response.json(true);
      }
      default: throw new Error("Unexpected Dokploy request");
    }
  }));
  return state;
}

let directory: string;
let workspace: ReturnType<typeof mockDokploy>;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "ai-routes-"));
  vi.stubEnv("SWITCHYARD_AI_NODES_DIR", join(directory, "nodes"));
  vi.stubEnv("SWITCHYARD_PENDING_CHANGES_DIR", join(directory, "pending"));
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-session-secret");
  session.token = sealSession(identity);
  workspace = mockDokploy();
  vi.mocked(probeAiNode).mockReset().mockResolvedValue(result);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

const routes = {
  list: [list, "GET"], get: [get, "GET"], create: [create, "POST"], patch: [patch, "PATCH"],
  remove: [remove, "DELETE"], probe: [probe, "POST"], wire: [wire, "POST"],
} as const;
type Route = keyof typeof routes;
const mutations = ["create", "patch", "remove", "probe", "wire"] as const;
const allRoutes: Route[] = ["list", "get", ...mutations];

async function call(route: Route, {
  id = "missing", body, query = scope, cookie = session.token, headers = { origin },
}: { id?: string; body?: unknown; query?: string; cookie?: string; headers?: HeadersInit } = {}, status = 200) {
  const [handle, method] = routes[route];
  const suffix = route === "list" || route === "create" ? "" : "/" + id;
  const action = route === "probe" || route === "wire" ? "/" + route : "";
  const request = new Request(`${origin}/api/ai-nodes${suffix}${action}${query}`, {
    method, headers, body: typeof body === "string" ? body : JSON.stringify(body),
  });
  if (cookie) request.headers.set("cookie", `${SESSION_COOKIE}=${cookie}`);
  const response = await handle(request, { params: Promise.resolve({ id }) });
  expect(response.headers.get("cache-control")).toBe("no-store");
  const text = await response.text();
  expect(text).not.toMatch(privateData);
  expect(response.status, route + " " + text).toBe(status);
  return JSON.parse(text);
}

async function createNode(query = scope): Promise<AiNode> {
  return (await call("create", { body: config, query }, 201)).node;
}

describe("AI node authorization", () => {
  it("refuses provider keys over plain remote HTTP and blocks Switchyard credentials on secure requests", async () => {
    vi.stubEnv("SWITCHYARD_ASSUME_HTTPS", "");
    const response = await create(new Request("http://dashboard.test/api/ai-nodes" + scope, {
      method: "POST", headers: { origin: "http://dashboard.test", cookie: SESSION_COOKIE + "=" + session.token },
      body: JSON.stringify(config),
    }));
    expect(response.status).toBe(403);
    expect(await response.text()).not.toMatch(privateData);
    for (const field of ["name", "apiKey", "defaultModel", "fallbackModel"]) {
      await call("create", { body: { ...config, [field]: "sy_device_" + "a_b-".repeat(10) } }, 400);
    }
    expect((await call("list")).nodes).toEqual([]);
  });

  it.each(allRoutes)("validates the caller's sealed session on %s before backend access", async (route) => {
    const expired = sealSession({ ...identity, iat: Date.now() - (SESSION_MAX_AGE + 1) * 1000 });
    for (const cookie of ["", "forged", expired]) {
      expect(await call(route, { cookie }, 401)).toMatchObject({ code: "unauthenticated" });
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(probeAiNode).not.toHaveBeenCalled();
  });

  it.each(mutations)("checks Origin and Sec-Fetch-Site for %s even without the proxy", async (route) => {
    const invalid: HeadersInit[] = [
      {}, { origin: "https://other.test" }, { origin, "sec-fetch-site": "cross-site" }, { origin, "sec-fetch-site": "same-site" },
      { origin: "https://other.test", "sec-fetch-site": "same-origin" },
    ];
    for (const headers of invalid) {
      expect(await call(route, { headers }, 403)).toMatchObject({ code: "forbidden" });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["member", "viewer"])("allows %s to read, denying all writes including probe and preview", async (role) => {
    const node = await createNode();
    workspace.role = role;
    expect(await call("list")).toEqual({ nodes: [node], canEdit: false });
    expect(await call("get", { id: node.id })).toEqual({ node });
    for (const route of mutations) await call(route, { id: node.id }, 403);
    expect(workspace.writes).toBe(0);
    expect(probeAiNode).not.toHaveBeenCalled();
  });

  it.each(["owner", "admin", "editor"])("allows %s to configure and probe a scoped node", async (role) => {
    workspace.role = role;
    const { id } = await createNode();
    expect(await call("list")).toMatchObject({ canEdit: true });
    expect(await call("probe", { id, headers: { "sec-fetch-site": "same-origin" } })).toEqual(result);
  });

  it("fails closed on unknown roles, revoked sessions and upstream failures even after a good request", async () => {
    const { id } = await createNode();
    for (const role of [undefined, "guest", ["admin"]]) {
      workspace.role = role;
      await call("get", { id }, 403);
      await call("probe", { id }, 403);
    }
    for (const status of [401, 403, 503]) {
      vi.mocked(fetch).mockResolvedValueOnce(new Response(config.apiKey, { status }));
      await call("probe", { id }, status);
    }
    expect(probeAiNode).not.toHaveBeenCalled();
  });

  it.each([
    [200, 403, "forbidden"],
    [401, 401, "unauthenticated"],
    [503, 503, "unavailable"],
  ] as const)("rechecks the caller after a role-only 401 when project.all returns %s", async (status, expected, code) => {
    const { id } = await createNode();
    vi.mocked(fetch).mockClear()
      .mockResolvedValueOnce(Response.json(workspace.tree))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json(status === 200 ? workspace.tree : null, { status }));
    expect(await call("probe", { id }, expected)).toMatchObject({ code });
    expect(vi.mocked(fetch).mock.calls.map(([url, init]) => {
      expect(new Headers(init?.headers).get("cookie")).toBe(identity.dokployCookie);
      return new URL(String(url)).pathname;
    })).toEqual(["/api/project.all", "/api/user.get", "/api/project.all"]);
    expect(probeAiNode).not.toHaveBeenCalled();
  });

  it("requires one unambiguous scope except for listing all authorized environments", async () => {
    for (const query of ["?projectId=p", "?environmentId=prod", scope + "&projectId=p", scope + "&environmentId=prod"]) {
      await call("list", { query }, 400);
    }
    for (const route of allRoutes) {
      if (route !== "list") await call(route, { query: "" }, 400);
      await call(route, { query: "?projectId=other&environmentId=prod" }, 403);
    }
    const prod = await createNode();
    const staging = await createNode(stage);
    const foreign = await createNode(other);
    expect((await call("list", { query: "" })).nodes).toEqual([prod, staging, foreign]);
    expect((await call("list")).nodes).toEqual([prod]);
    workspace.tree.pop();
    expect((await call("list", { query: "" })).nodes).toEqual([prod, staging]);
    await call("get", { query: other, id: foreign.id }, 403);
  });

  it("refuses ambiguous service types, environments and projects", async () => {
    const { id } = await createNode();
    workspace.prod.compose.push({ composeId: "app" });
    await call("wire", { id, body: { serviceId: "app" } }, 403);
    workspace.prod.compose.pop();
    workspace.tree[1].environments[0].environmentId = "prod";
    await call("probe", { id }, 403);
    workspace.tree[1].environments[0].environmentId = "dev";
    workspace.tree[1].projectId = "p";
    await call("remove", { id }, 403);
    expect(probeAiNode).not.toHaveBeenCalled();
    expect(workspace.writes).toBe(0);
  });

  it("checks environment ownership and active membership before loading a saved connection", async () => {
    const { id } = await createNode();
    Object.assign(workspace.prod, { projectId: "other" });
    await call("probe", { id }, 403);
    Object.assign(workspace.prod, { projectId: "p" });
    Object.assign(workspace.tree[0], { organizationId: "org" });
    for (const user of [
      { role: "owner" },
      { role: "editor", organizationId: "foreign" },
      { role: "admin", organizationId: "org", activeOrganizationId: "foreign" },
    ]) {
      vi.mocked(fetch).mockResolvedValueOnce(Response.json(workspace.tree)).mockResolvedValueOnce(Response.json(user));
      await call("probe", { id }, 403);
    }
    expect(probeAiNode).not.toHaveBeenCalled();
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(workspace.tree))
      .mockResolvedValueOnce(Response.json({ role: "owner", activeOrganizationId: "org", organizationId: "org" }));
    expect(await call("probe", { id })).toEqual(result);
  });

  it("denies access by node ID across visible scopes, including probe, wire and delete", async () => {
    const { id } = await createNode(stage);
    for (const route of ["get", "patch", "probe", "wire", "remove"] as const) {
      const body = route === "wire" ? { serviceId: "app" } : route === "patch" ? { name: "transfer" } : undefined;
      await call(route, { id, body }, 404);
    }
    expect(probeAiNode).not.toHaveBeenCalled();
    expect((await call("get", { id, query: stage })).node.name).toBe(config.name);
  });
});

describe("AI node CRUD and probes", () => {
  it("returns only public fields and preserves, replaces and explicitly clears the key", async () => {
    const node = await createNode();
    const { id } = node;
    expect(node).toMatchObject({ hasApiKey: true, projectId: "p", environmentId: "prod", connectedServiceIds: [] });
    expect(await call("probe", { id })).toEqual(result);
    const body = { name: "Renamed", position: { x: 1, y: -2 } };
    const edited = await call("patch", { id, body });
    expect(edited.node).toEqual({ ...node, ...body, lastProbe: result });
    expect(await call("get", { id })).toEqual(edited);
    expect((await call("list")).nodes).toEqual([edited.node]);
    await call("probe", { id });
    expect(probeAiNode).toHaveBeenLastCalledWith(edited.node, config.apiKey);
    await call("patch", { id, body: { endpointUrl: "https://other.example" } }, 400);
    await call("patch", { id, body: { providerType: "anthropic-compatible" } }, 400);
    for (const apiKey of ["sk-replaced-key", null]) {
      const { node: updated } = await call("patch", { id, body: { apiKey } });
      expect(updated.hasApiKey).toBe(Boolean(apiKey));
      expect(updated.lastProbe).toBeUndefined();
      await call("probe", { id });
      expect(probeAiNode).toHaveBeenLastCalledWith(updated, apiKey ?? undefined);
    }
    expect(await call("remove", { id })).toEqual({ deleted: true });
    await call("get", { id }, 404);
    expect((await call("list")).nodes).toEqual([]);
  });

  it("rejects malformed, oversized and invalid configuration without echoing the input", async () => {
    await call("create", { body: config.apiKey }, 400);
    await call("create", { body: [config] }, 400);
    await call("create", { body: { ...config, name: "x".repeat(16384) } }, 413);
    for (const change of [
      { providerType: "unknown" }, { defaultModel: "bad\nVAR=value" }, { apiKey: "" },
      { endpointUrl: "http://metadata.google.internal" }, { endpointUrl: "https://user:sk-hidden-key@example.org" },
    ]) await call("create", { body: { ...config, ...change } }, 400);
    expect((await call("list")).nodes).toEqual([]);
    const { id } = await createNode();
    for (const body of [{ id }, { projectId: "other" }, { environmentId: "stage" }, { lastProbe: result },
      { connectedServiceIds: ["app"] }, { hasApiKey: false }, { position: { x: 1 } }]) {
      await call("patch", { id, body }, 400);
    }
  });

  it("keeps the completed probe when an overlapping older check returns late", async () => {
    const { id } = await createNode();
    vi.mocked(probeAiNode).mockImplementationOnce(async () => {
      await call("probe", { id });
      return { ...result, status: "offline", models: [] };
    });
    expect(await call("probe", { id })).toEqual(result);
    expect((await call("get", { id })).node.lastProbe).toEqual(result);
  });

  it("suppresses sensitive failures and refuses to cache results from a superseded connection", async () => {
    const { id } = await createNode();
    vi.mocked(probeAiNode).mockRejectedValueOnce(new Error("Authorization: Bearer " + config.apiKey));
    await call("probe", { id }, 503);
    vi.mocked(probeAiNode).mockImplementationOnce(async () => {
      await call("patch", { id, body: { defaultModel: "new" } });
      return result;
    });
    await call("probe", { id }, 409);
    expect((await call("get", { id })).node.lastProbe).toBeUndefined();
  });
});

describe("AI node wire route", () => {
  it("keeps preview and apply on the request principal if the ambient cookie differs", async () => {
    const { id } = await createNode();
    const cookie = session.token;
    session.token = sealSession({ ...identity, dokployCookie: "dokploy=unrelated" });
    const body = { serviceId: "app" };
    const { preview } = await call("wire", { id, body, cookie });
    await call("wire", { id, body: { ...body, revision: preview.revision }, cookie });
    expect(workspace.writes).toBe(1);
  });

  it("rejects unowned, cross-environment, database and malformed targets before loading service variables", async () => {
    const { id } = await createNode();
    for (const serviceId of ["staging", "foreign", "db", "unmanaged"]) {
      await call("wire", { id, body: { serviceId } }, 403);
    }
    for (const body of [{}, { serviceId: "app", revision: "bad" }, { serviceId: "app", includeApiKey: "yes" }]) {
      await call("wire", { id, body }, 400);
    }
    expect(vi.mocked(fetch).mock.calls.every(([url]) => /\/(project\.all|user\.get)$/.test(String(url)))).toBe(true);
  });

  it("reviews masked variables, binds the preview to its target and records only successful pending changes", async () => {
    const { id } = await createNode();
    const body = { serviceId: "app", includeApiKey: true };
    const { preview, node } = await call("wire", { id, body });
    expect(node.connectedServiceIds).toEqual([]);
    expect(workspace.writes).toBe(0);
    expect(preview.variables).toContainEqual({ key: "SWITCHYARD_AI_MODEL", value: config.defaultModel, action: "update", secret: false });
    for (const key of ["OPENAI_API_KEY", "SWITCHYARD_AI_API_KEY"]) {
      expect(preview.variables).toContainEqual({ key, value: "••••••••", action: "add", secret: true });
    }
    const reviewed = { ...body, revision: preview.revision };
    await call("wire", { id, body: { ...reviewed, serviceId: "stack" } }, 409);
    await call("wire", { id, body: { ...reviewed, includeApiKey: false } }, 409);
    expect(workspace.writes).toBe(0);
    const applied = await call("wire", { id, body: reviewed });
    expect(applied.node.connectedServiceIds).toEqual(["app"]);
    expect(workspace.writes).toBe(1);
    expect(variableValues(workspace.app.env)).toMatchObject({
      TOKEN: "private-value", OPENAI_API_KEY: config.apiKey, SWITCHYARD_AI_MODEL: config.defaultModel,
    });
    expect(await readPendingChanges("application", "app", workspace.app)).toMatchObject({ count: 7 });
    expect(await call("get", { id })).toEqual({ node: applied.node });
    workspace.prod.applications = [];
    expect((await call("get", { id })).node.connectedServiceIds).toEqual([]);
    expect((await call("list")).nodes[0].connectedServiceIds).toEqual([]);
  });

  it("defaults to keyless compose wiring and moves the edge on rewire", async () => {
    const first = await createNode();
    const second = await createNode();
    const body = { serviceId: "stack" };
    for (const { id } of [first, second]) {
      const { preview } = await call("wire", { id, body });
      expect(preview.variables).toHaveLength(5);
      await call("wire", { id, body: { ...body, revision: preview.revision } });
    }
    expect(workspace.stack.env).not.toContain(config.apiKey);
    expect(await readPendingChanges("compose", "stack", workspace.stack)).toMatchObject({ count: 5 });
    expect((await call("get", { id: first.id })).node.connectedServiceIds).toEqual([]);
    expect((await call("get", { id: second.id })).node.connectedServiceIds).toEqual(["stack"]);
  });

  it("never returns or logs an upstream error that echoes the raw environment and leaves the edge unset", async () => {
    const logs = [vi.spyOn(console, "warn"), vi.spyOn(console, "error"), vi.spyOn(console, "log")];
    const { id } = await createNode();
    const body = { serviceId: "app", includeApiKey: true };
    const { preview } = await call("wire", { id, body });
    for (const status of [403, 500]) {
      workspace.saveError = status;
      await call("wire", { id, body: { ...body, revision: preview.revision } }, status === 403 ? 403 : 503);
    }
    expect((await call("get", { id })).node.connectedServiceIds).toEqual([]);
    expect(workspace.writes).toBe(0);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });
});
