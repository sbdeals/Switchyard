import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as graph } from "@/app/api/projects/[projectId]/context-graph/route";
import { GET as drivers } from "@/app/api/agent-drivers/route";
import { GET as receipts } from "@/app/api/agent-receipts/route";
import { POST as create, GET as list } from "@/app/api/agent-sessions/route";
import { GET as detail, DELETE as remove } from "@/app/api/agent-sessions/[id]/route";
import { POST as turn } from "@/app/api/agent-sessions/[id]/turns/route";
import { POST as handoff } from "@/app/api/agent-sessions/[id]/handoff/route";
import { POST as decide } from "@/app/api/agent-sessions/[id]/approvals/[approvalId]/route";
import { sealSession } from "../session";
import { AgentSessionStore, toolDrafts } from "./store";
import { readAgentSettings, writeAgentSettings } from "./preferences";
import type { AgentAccess, ToolRules } from "./preferences-types";
import { toolCatalog } from "./tools/catalog";
import type { AgentSession, AgentTurnEvent, ApprovalRecord, ToolCallRecord, ToolRequest } from "./types";

const state = vi.hoisted(() => ({
  token: "", logs: vi.fn(), runtime: vi.fn(), spawn: vi.fn(),
  listContainers: vi.fn(), getContainer: vi.fn(), exec: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: state.token }) }) }));
vi.mock("node:child_process", () => ({ spawn: state.spawn }));
vi.mock("dockerode", () => ({ default: class {
  listContainers = state.listContainers;
  getContainer = state.getContainer;
} }));
vi.mock("../docker", async importOriginal => ({
  ...await importOriginal<typeof import("../docker")>(),
  listRuntimeStates: state.runtime, readDeploymentRuntimeLogs: state.logs,
}));

const scope = { projectId: "p", environmentId: "e" };
const initial = { ...scope, driverId: "codex-cli" };
const origin = "http://dashboard.test";
const params = (id: string, approvalId = "") => ({ params: Promise.resolve({ id, approvalId }) });
const project = (projectId = "p") => ({ params: Promise.resolve({ projectId }) });
const network = vi.fn<typeof fetch>();
const writes: string[] = [];
let root: string;
let actor: string;
let role: string | undefined;
let organizationId: string | undefined;
let projectOrganization: string | undefined;
let overrides: Record<string, unknown>;
let generated: { composeId: string; environmentId: string };
let databasePassword: string | undefined;
let visible: boolean;
let permitted: boolean;
let secret: string;
let failureStatus: number;
let onWrite: (() => Promise<void>) | undefined;

function req(method = "GET", data?: unknown, query = "", headers: Record<string, string> = { origin }) {
  return new Request(origin + "/api/agent-sessions" + query, {
    method, headers: { "Content-Type": "application/json", cookie: "switchyard_session=" + state.token, ...headers },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
}

function live(id: string, input: object, signal?: AbortSignal) {
  const request = req("POST", input, "", { origin, accept: "application/x-ndjson" });
  return turn(signal ? new Request(request, { signal }) : request, params(id));
}

async function read(response: Response, status = 200) {
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const text = await response.text();
  expect(response.status, text).toBe(status);
  expect(text).not.toMatch(/canary|dokploy=|backend-error/);
  return text ? JSON.parse(text) : null;
}

async function start(): Promise<AgentSession> {
  const { session } = await read(await create(req("POST", initial)), 201);
  return session;
}

async function plan(id: string, fields: Record<string, string> = { action: "service.deploy" }): Promise<ApprovalRecord> {
  const { session } = await read(await turn(req("POST", { kind: "plan", ...fields }), params(id)));
  const approval = session.approvals.at(-1);
  expect(approval.status).toBe("pending_approval");
  expect(approval.action.diff).toContain("+ ");
  expect(approval.actionDigest).toMatch(/^sha256:/);
  return approval;
}

function approve(id: string, entry: ApprovalRecord | ToolCallRecord) {
  return decide(req("POST", { decision: "approve", actionDigest: entry.actionDigest }), params(id, entry.id));
}

const journal = () => new AgentSessionStore("user:owner");
async function access(mode: AgentAccess, name = "Agent", toolRules: ToolRules = {}) {
  const store = journal();
  const { revision } = await readAgentSettings(store, scope.projectId, true);
  return writeAgentSettings(store, scope.projectId, true, { revision, name, access: mode, toolRules });
}

async function ollama(run: (init: RequestInit) => Promise<Response>) {
  vi.stubEnv("SWITCHYARD_OLLAMA_URL", "http://127.0.0.1:11434");
  vi.stubEnv("SWITCHYARD_OLLAMA_MODEL", "installed");
  const { session } = await read(await create(req("POST", { ...scope, driverId: "local-ollama" })), 201);
  const remote = network.getMockImplementation()!;
  network.mockImplementation((url, init) => String(url) === "http://127.0.0.1:11434/api/chat"
    ? run(init!) : remote(url, init));
  return session as AgentSession;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agent-api-"));
  vi.stubEnv("SWITCHYARD_AGENT_SESSIONS_DIR", join(root, "journal"));
  vi.stubEnv("SWITCHYARD_PENDING_CHANGES_DIR", join(root, "pending"));
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-storage-canary");
  vi.stubEnv("SWITCHYARD_AGENT_CLI_DIR", "");
  vi.stubEnv("SWITCHYARD_OPENAI_BASE_URL", "");
  vi.stubEnv("SWITCHYARD_OLLAMA_URL", "");
  state.token = sealSession({ email: "same@example.test", dokployCookie: "dokploy=canary" });
  state.logs.mockReset().mockResolvedValue({ lines: [{ text: "failure env-canary Bearer logs-canary" }] });
  state.runtime.mockReset().mockRejectedValue(new Error("no docker"));
  state.spawn.mockReset();
  state.listContainers.mockReset();
  state.getContainer.mockReset();
  state.exec.mockReset();
  actor = "owner";
  role = "owner";
  organizationId = projectOrganization = undefined;
  overrides = {};
  generated = { composeId: "generated", environmentId: "e" };
  databasePassword = undefined;
  permitted = visible = true;
  secret = "env-canary";
  failureStatus = 0;
  writes.length = 0;
  onWrite = undefined;
  vi.stubGlobal("fetch", network.mockReset().mockImplementation(async (url, init) => {
    if (new Headers(init?.headers).get("cookie") !== "dokploy=canary") throw new Error("Unexpected account");
    const path = String(url).split("/api/")[1];
    if (init?.method === "POST") {
      writes.push(path);
      await onWrite?.();
      if (failureStatus) return new Response("backend-error", { status: failureStatus });
      if (path === "compose.deployTemplate") return Response.json({ composeId: generated.composeId });
      return Response.json({});
    }
    if (path === "project.all") return Response.json(visible ? [{
      projectId: "p", organizationId: projectOrganization, name: "Project", env: "SHARED=shared-canary",
      environments: [{ environmentId: "e", name: "Main", compose: permitted ? [{ composeId: "stack" }] : [],
        postgres: databasePassword ? [{ postgresId: "database" }] : [] },
        { environmentId: "other", name: "Other" }],
    }] : []);
    if (path === "user.get") return Response.json({ userId: actor, activeOrganizationId: organizationId, role });
    if (path.startsWith("environment.one?")) return Response.json({ env: "REGION=region-canary" });
    if (path === "postgres.one?postgresId=database") return Response.json({
      postgresId: "database", environmentId: "e", name: "Data", appName: "data-server", databasePassword,
    });
    if (path === "compose.one?composeId=stack") return Response.json({
      composeId: "stack", environmentId: "e", name: "Backend", appName: "backend", serverId: null, composeStatus: "error",
      env: "TOKEN=" + secret, deployments: [{ status: "error", title: "deployment-canary" }],
      ...overrides,
    });
    if (path === "compose.templates") return Response.json([{ id: "redis", version: "v1", name: "Cache" }]);
    if (path === "compose.one?composeId=generated") return Response.json(generated);
    throw new Error("Unexpected call " + path);
  }));
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const mutations = [
  (r: Request) => create(r), (r: Request) => turn(r, params("id")), (r: Request) => handoff(r, params("id")),
  (r: Request) => decide(r, params("id")), (r: Request) => remove(r, params("id")),
];

describe("agent request boundary", () => {
  it("propagates driver discovery cancellation", async () => {
    const stopped = new Request(req(), { signal: AbortSignal.abort("request-canary") });
    expect((await read(await drivers(stopped), 409)).code).toBe("cancelled");
  });

  it("requires real sealed credentials on all endpoints and revalidates upstream", async () => {
    for (const token of ["", "forged", sealSession({ dokployCookie: "expired", email: "", iat: 1 })]) {
      state.token = token;
      for (const invoke of [drivers, list, receipts, (r: Request) => graph(r, project()), (r: Request) => detail(r, params("id"))]) {
        await read(await invoke(req()), 401);
      }
      for (const invoke of mutations) await read(await invoke(req(invoke === mutations.at(-1) ? "DELETE" : "POST")), 401);
    }
    expect(network).not.toHaveBeenCalled();
    state.token = sealSession({ email: "", dokployCookie: "revoked" });
    network.mockResolvedValueOnce(new Response("backend-error", { status: 401 }));
    await read(await drivers(req()), 401);
  });

  it("checks Origin and Sec-Fetch-Site before any effect including DELETE", async () => {
    const denied: Record<string, string>[] = [{}, { origin: "https://evil.test" }, { origin, "sec-fetch-site": "cross-site" },
      { origin: "https://evil.test", "sec-fetch-site": "same-origin" },
      { origin: "https://dashboard.test", "sec-fetch-site": "same-origin" },
      { "sec-fetch-site": "same-site" }, { origin: "null", "sec-fetch-site": "same-origin" }];
    for (const headers of denied) for (const invoke of mutations) {
      await read(await invoke(req(invoke === mutations.at(-1) ? "DELETE" : "POST", initial, "", headers)), 403);
    }
    expect(network).not.toHaveBeenCalled();
    await read(await create(req("POST", initial, "", { "sec-fetch-site": "same-origin" })), 201);
  });

  it("validates scope, duplicate query strings, choices and bounded JSON without echoing input", async () => {
    await read(await graph(req(), project("..")), 400);
    await read(await graph(req(), project("unknown")), 403);
    for (const suffix of ["?environmentId=", "?includeLogs=1", "?environmentId=e&environmentId=other"]) {
      await read(await graph(req("GET", undefined, suffix), project()), 400);
    }
    await read(await graph(req("GET", undefined, "?environmentId=denied&includeLogs=true"), project()), 403);
    await read(await list(req("GET", undefined, "?projectId=p&environmentId=no")), 403);
    await read(await create(req("POST", { ...initial, projectId: "no" })), 403);
    await read(await create(req("POST", { ...initial, apiKey: "canary" })), 400);
    await read(await create(req("POST", { ...initial, driverId: "sh" })), 400);
    await read(await create(req("POST", { ...initial, driverId: "a".repeat(26000) })), 400);
    expect(state.logs).not.toHaveBeenCalled();
    const snapshot = await read(await graph(req("GET", undefined, "?environmentId=e&includeLogs=true"), project()));
    expect(snapshot.logs[0].trust).toBe("data-only");
    expect(snapshot.services.map((s: { serviceId: string }) => s.serviceId)).toEqual(["stack"]);
    expect(snapshot.services[0].envShape).toHaveLength(3);
    expect((await read(await drivers(req()))).drivers).toHaveLength(5);
  });

  it("rejects unsupported fields, non-JSON, broken UTF-8, unexpected bodies and invalid IDs", async () => {
    const { id } = await start();
    await read(await drivers(req("GET", undefined, "?apiKey=canary")), 400);
    await read(await create(req("POST", initial, "?session=canary")), 400);
    await read(await create(req("POST", initial, "", { origin, "content-type": "text/plain" })), 400);
    await read(await create(req("POST", initial, "", { origin, "content-length": "99999" })), 400);
    for (const body of ["{canary", Buffer.from([0x22, 0xff, 0x22]), "null", "[]"]) {
      await read(await create(new Request(origin, { method: "POST", headers: req().headers, body })), 400);
    }
    for (const bad of ["../secret", id + "/other", id.toUpperCase(), "x".repeat(200)]) {
      await read(await detail(req(), params(bad)), 400);
      await read(await remove(req("DELETE"), params(bad)), 400);
    }
    await read(await turn(req("POST", { kind: "ask", prompt: "x".repeat(4097) }), params(id)), 400);
    await read(await remove(req("DELETE", {}), params(id)), 400);
    await read(await detail(req("GET", undefined, "?projectId=other"), params(id)), 400);
    expect((await read(await detail(req(), params(id)))).session.id).toBe(id);
    await read(await remove(new Request(origin, { method: "DELETE", headers: req().headers, body: "" }), params(id)), 204);
  });

  it("pins RPCs to the authenticated request and rejects duplicate sealed credentials", async () => {
    const request = req("POST", initial);
    const other = sealSession({ email: "same@example.test", dokployCookie: "different=account" });
    await read(await drivers(req("GET", undefined, "", {
      cookie: "switchyard_session=" + state.token + "; switchyard_session=" + other,
    })), 401);
    expect(network).not.toHaveBeenCalled();
    state.token = other; // the framework cookie store is no longer the verified request
    await read(await create(request), 201);
    for (const [, init] of network.mock.calls) {
      expect(new Headers(init?.headers).get("cookie")).toBe("dokploy=canary");
      expect(init?.redirect).toBe("error");
    }
  });

  it("isolates all ID-based operations by user, active organization and project ownership", async () => {
    organizationId = projectOrganization = "alpha";
    const { id } = await start();
    const entry = await plan(id);
    for (const change of ["user", "organization", "transfer", "service"]) {
      actor = change === "user" ? "other" : "owner";
      organizationId = change === "organization" ? "beta" : "alpha";
      projectOrganization = change === "transfer" ? "beta" : "alpha";
      permitted = change !== "service";
      const status = change === "user" || change === "organization" ? 404 : 403;
      expect((await read(await list(req("GET", undefined, "?projectId=p&environmentId=e")))).sessions).toEqual([]);
      await read(await detail(req(), params(id)), status);
      await read(await turn(req("POST", { kind: "diagnose" }), params(id)), status);
      await read(await handoff(req("POST", { driverId: "claude-code" }), params(id)), status);
      await read(await approve(id, entry), status);
      await read(await remove(req("DELETE"), params(id)), status);
    }
    expect(writes).toEqual([]);
  });

  it("fails closed when the workspace gains a service absent from the authorizing tree", async () => {
    network.mockResolvedValueOnce(Response.json([{ projectId: "p", environments: [{ environmentId: "e" }] }]));
    await read(await graph(req("GET", undefined, "?includeLogs=true"), project()), 403);
    expect(network).toHaveBeenCalledTimes(2);
    overrides = { environmentId: "other" };
    await read(await graph(req("GET", undefined, "?environmentId=e&includeLogs=true"), project()), 403);
    expect(state.logs).not.toHaveBeenCalled();
  });

  it("rejects a stale organization before fetching graph details or opening a session", async () => {
    organizationId = "alpha";
    projectOrganization = "beta";
    await read(await graph(req("GET", undefined, "?includeLogs=true"), project()), 403);
    await read(await create(req("POST", initial)), 403);
    expect(network.mock.calls.every(([url]) => /\/(project\.all|user\.get)$/.test(String(url)))).toBe(true);
    expect(state.logs).not.toHaveBeenCalled();
  });

  it("rechecks write access on approval and keeps read-only analysis on the host", async () => {
    const { id } = await start();
    const entry = await plan(id);
    await read(await handoff(req("POST", { driverId: "local-ollama" }), params(id)));
    vi.stubEnv("SWITCHYARD_OLLAMA_URL", "http://127.0.0.1:11434");
    vi.stubEnv("SWITCHYARD_OLLAMA_MODEL", "installed");
    for (role of ["member", "viewer", "unknown", undefined]) {
      await read(await approve(id, entry), 403);
      await read(await drivers(req()));
      const { session } = await read(await turn(req("POST", { kind: "ask", prompt: "Check health" }), params(id)));
      expect(session.turns.at(-1).source).toBe("builtin");
      expect(session.approvals[0].status).toBe("pending_approval");
    }
    expect(network.mock.calls.some(([url]) => String(url).includes("127.0.0.1:11434"))).toBe(false);
    expect(writes).toEqual([]);
    role = "editor";
    await read(await approve(id, entry));
    expect(writes).toEqual(["compose.deploy"]);
  });

  it("rejects ambiguous, malformed or excessive project membership before any detail request", async () => {
    for (const compose of [
      [{ composeId: "stack" }, { composeId: "stack" }],
      [{ composeId: "../secret" }],
      Array.from({ length: 257 }, (_, i) => ({ composeId: "stack" + i })),
    ]) {
      const tree = [{ projectId: "p", environments: [{ environmentId: "e", compose }] }];
      network.mockResolvedValueOnce(Response.json(tree)).mockResolvedValueOnce(Response.json(tree));
      await read(await graph(req(), project()), 403);
    }
    expect(network).toHaveBeenCalledTimes(6);
    expect(state.logs).not.toHaveBeenCalled();
  });

  it("never reflects a backend exception, parser diagnostic or stack trace", async () => {
    network.mockRejectedValueOnce(new Error("backend-error canary\n    at private/path:10"));
    expect(await read(await graph(req(), project()), 503)).toEqual({ error: "Workspace unavailable.", code: "unavailable" });
    const { id } = await start();
    const journal = join(root, "journal");
    await writeFile(join(journal, (await readdir(journal))[0], id + ".json"), "{canary");
    await read(await detail(req(), params(id)), 503);
    await read(await remove(req("DELETE"), params(id)), 503);
  });

  it("isolates users sharing an email and denies access after project or service permission loss", async () => {
    const { id } = await start();
    const scoped = () => list(req("GET", undefined, "?projectId=p&environmentId=e"));
    actor = "bob";
    expect((await read(await scoped())).sessions).toEqual([]);
    await read(await detail(req(), params(id)), 404);
    actor = "owner";
    permitted = false;
    expect((await read(await scoped())).sessions).toEqual([]);
    await read(await detail(req(), params(id)), 403);
    await read(await handoff(req("POST", { driverId: "claude-code" }), params(id)), 403);
    visible = false;
    await read(await turn(req("POST", { kind: "diagnose" }), params(id)), 403);
    await read(await remove(req("DELETE"), params(id)), 403);
    expect(writes).toEqual([]);
  });
});

describe("provider-independent agent permissions", () => {
  const deploy = { kind: "plan", action: "service.deploy", targetServiceId: "stack" };
  const direct = (revision: string) => ({ ...deploy, runNow: true, settingsRevision: revision, requestId: randomUUID() });

  it("never defaults a plan to deploy, even with only one service or a prompt naming a deployment", async () => {
    const { id } = await start();
    for (const input of [
      { kind: "plan" }, { kind: "plan", prompt: "Deploy this" }, { kind: "plan", targetServiceId: "stack" },
    ]) await read(await turn(req("POST", input), params(id)), 400);
    expect((await journal().get(id)).approvals).toHaveLength(0);
    // Only the older review flow can omit a lone target. It still requires an explicit action.
    expect((await plan(id)).action.targetId).toBe("stack");
    databasePassword = "test-canary";
    await read(await turn(req("POST", { kind: "plan", action: "service.deploy" }), params(id)), 400);
    expect(writes).toEqual([]);
  });

  it("allows read analysis but blocks new proposals and approval of a pending change after a downgrade", async () => {
    const { id } = await start();
    const entry = await plan(id);
    await access("read");
    for (const kind of ["ask", "diagnose"]) {
      await read(await turn(req("POST", { kind, prompt: "Please deploy" }), params(id)));
    }
    await read(await turn(req("POST", deploy), params(id)), 403);
    await read(await approve(id, entry), 403);
    expect((await journal().get(id)).approvals).toEqual([entry]);
    await access("full");
    role = "viewer";
    await read(await turn(req("POST", deploy), params(id)), 403);
    await read(await approve(id, entry), 403);
    expect(writes).toEqual([]);
  });

  it("requires an explicit action, target, request ID, and current full permission to run immediately", async () => {
    const { id } = await start();
    await read(await turn(req("POST", direct((await access("ask")).revision)), params(id)), 403);
    const now = direct((await access("full")).revision);
    for (const change of [
      { requestId: undefined }, { requestId: "bad" }, { action: undefined }, { targetServiceId: undefined },
      { runNow: "true" }, { runNow: false }, { settingsRevision: undefined }, { settingsRevision: "bad" },
      { action: "service.remove" }, { action: "blueprint.apply", templateId: "redis" }, { script: "command" },
      { kind: "ask", prompt: "Deploy" }, { kind: "diagnose" },
    ]) await read(await turn(req("POST", { ...now, ...change }), params(id)), 400);
    await read(await turn(req("POST", { ...now, targetServiceId: "other" }), params(id)), 403);
    await access("ask");
    await access("full");
    await read(await turn(req("POST", now), params(id)), 409);
    expect((await journal().get(id)).turns).toHaveLength(0);
    await plan(id);
    expect(writes).toEqual([]);
  });

  it("applies tool rules to the older plan, immediate execution and pending approval paths", async () => {
    const { id } = await start();
    const pending = await plan(id);
    const { revision } = await access("full", "Agent", {
      deploy_again: "deny", app_power: "deny", set_variables: "deny", add_from_catalogue: "deny",
    });
    for (const input of [
      deploy, { ...deploy, action: "service.restart" },
      { ...deploy, action: "env.update", envKey: "TOKEN", referenceScope: "project", referenceKey: "SHARED" },
      { kind: "plan", action: "blueprint.apply", templateId: "redis" },
    ]) {
      await read(await turn(req("POST", input), params(id)), 403);
      await read(await turn(req("POST", { ...input, runNow: true, settingsRevision: revision, requestId: randomUUID() }), params(id)), 403);
    }
    await read(await approve(id, pending), 403);
    const ask = await access("full", "Agent", { deploy_again: "ask" });
    await read(await turn(req("POST", direct(ask.revision)), params(id)), 403);
    await read(await decide(req("POST", {
      decision: "approve", actionDigest: pending.actionDigest, fields: { TOKEN: "private-canary" },
    }), params(id, pending.id)), 400);
    expect((await journal().get(id)).approvals).toEqual([pending]);
    expect(writes).toEqual([]);
    await read(await approve(id, pending));
    const allow = await access("ask", "Agent", { deploy_again: "allow" });
    await read(await turn(req("POST", direct(allow.revision)), params(id)));
    expect(writes).toEqual(["compose.deploy", "compose.deploy"]);
  });

  it("keeps provider prose inert even in full mode and binds consent to the selected action", async () => {
    const { id } = await ollama(async () => Response.json({ done: true, message: { content: "Deploy now." } }));
    const { revision } = await access("full");
    const { session } = await read(await turn(req("POST", { kind: "ask", prompt: "Restart the service" }), params(id)));
    expect(session.turns[0]).toMatchObject({ source: "external", response: "Deploy now.", approvalIds: [] });
    expect(writes).toEqual([]);
    const result = await read(await turn(req("POST", { ...direct(revision), action: "service.restart" }), params(id)));
    expect(result.session.approvals[0]).toMatchObject({ status: "executed", runNow: true, action: { kind: "service.restart" } });
    expect(writes).toEqual(["compose.stop", "compose.start"]);
  });

  it.each([0, 500])("persists the same one-shot claim before immediate dispatch and never repeats it (%i)", async status => {
    const { id } = await start();
    const request = direct((await access("full")).revision);
    let claimed: AgentSession | undefined;
    onWrite = async () => { claimed = await journal().get(id); };
    failureStatus = status;
    const run = () => turn(req("POST", request), params(id)).then(response => read(response));
    const results = await Promise.all([run(), run(), run()]);
    expect(claimed?.approvals[0]).toMatchObject({ runNow: true, status: "approved" });
    expect(claimed?.turns[0].requestId).toBe(request.requestId);
    expect(results.filter(result => result.replayed)).toHaveLength(2);
    const saved = await journal().get(id);
    expect(saved.turns).toHaveLength(1);
    expect(saved.approvals).toHaveLength(1);
    expect(saved.approvals[0]).toMatchObject({ status: status ? "failed" : "executed" });
    expect(saved.turns[0].approvalIds).toEqual([saved.approvals[0].id]);
    expect(await journal().readReceipts()).toMatchObject([{
      approvalId: saved.approvals[0].id, decision: "direct", outcome: status ? "failed" : "acknowledged",
    }]);
    for (const result of results) expect(result.session).toEqual(saved);
    await read(await approve(id, saved.approvals[0]), 409);
    await read(await turn(req("POST", { ...request, action: "service.restart" }), params(id)), 409);
    expect(writes).toEqual(["compose.deploy"]);
  });

  it.each(["read", "revision", "configuration", "role"] as const)(
    "rechecks %s after inference before committing or executing a direct request", async change => {
      const { id } = await ollama(async () => {
        if (change === "read") await access("read");
        if (change === "revision") await access("full", "Renamed");
        if (change === "configuration") secret = "changed-canary";
        if (change === "role") role = "viewer";
        return Response.json({ done: true, message: { content: "Proceed." } });
      });
      const request = direct((await access("full")).revision);
      await read(await turn(req("POST", request), params(id)), change === "read" || change === "role" ? 403 : 409);
      expect((await journal().get(id)).turns).toEqual([]);
      expect(writes).toEqual([]);
    },
  );

  it("rechecks the role after a durable claim and consumes it on denial without dispatch", async () => {
    const { id } = await start();
    const entry = await plan(id);
    const remote = network.getMockImplementation()!;
    network.mockImplementation(async (url, init) => {
      if (String(url).endsWith("user.get") && (await journal().get(id)).approvals[0].status === "approved") {
        role = "viewer";
      }
      return remote(url, init);
    });
    await read(await approve(id, entry), 403);
    expect((await journal().get(id)).approvals[0].status).toBe("failed");
    expect(await journal().readReceipts()).toMatchObject([{ outcome: "not_sent" }]);
    await read(await approve(id, entry), 409);
    expect(writes).toEqual([]);
  });
});

describe("agent tools through the authenticated API", () => {
  const shell = { name: "run_in_app", input: { app: "Backend", command: "printf ready" } } as const;
  const deploy = { name: "deploy_again", input: { app: "stack" } } as const;
  const call = (session: AgentSession, settingsRevision: string, tool?: ToolRequest) => ({
    kind: "ask", tools: true, settingsRevision, expectedDriverId: session.activeDriver, requestId: randomUUID(), tool,
  });
  const send = (id: string, body: object, status = 200) => turn(req("POST", body), params(id)).then(r => read(r, status));
  const last = (session: AgentSession) => session.turns.at(-1)!.tools!.at(-1)!;
  let startedAt: string;

  beforeEach(() => {
    startedAt = "2026-12-27T09:00:00Z";
    const Id = "c".repeat(64);
    const Labels = { "com.docker.compose.project": "backend" };
    const stdout = Buffer.from("service-ready runtime-canary env-canary");
    const header = Buffer.alloc(8);
    header[0] = 1;
    header.writeUInt32BE(stdout.length, 4);
    state.runtime.mockResolvedValue({ compose: new Map([["backend", ["running"]]]), swarm: new Map() });
    state.listContainers.mockResolvedValue([{ Id, Labels, State: "running" }]);
    state.getContainer.mockReturnValue({
      inspect: async () => ({
        Id, Config: { Labels, Env: ["AUTH=runtime-canary"] }, State: { Running: true, StartedAt: startedAt }, HostConfig: {}, Mounts: [],
      }),
      exec: state.exec,
    });
    state.exec.mockResolvedValue({
      start: async () => Readable.from([header, stdout]),
      inspect: async () => ({ ExitCode: 0, Running: false, ContainerID: Id }),
    });
  });

  it.each([
    deploy,
    { name: "set_variables", input: { app: "stack", set: { MODE: "production" } } },
    { name: "set_variables", input: { app: "stack", set: { PW: "${{Data.PGPASSWORD}}" } } },
    { name: "ask_for_secret", input: { app: "stack", name: "TOKEN", why: "Configure the API" } },
    { name: "connect", input: { app: "stack", database: "Data" } },
  ] as const)("rejects $name if a resolved database credential rotates without changing the graph (#%#)", async tool => {
    databasePassword = "original-canary";
    const newReference = tool.name === "connect" || (tool.name === "set_variables" && "PW" in tool.input.set);
    overrides = { env: newReference ? "" : "PW=${{Data.PGPASSWORD}}" };
    const session = await start();
    const request = call(session, (await access("ask")).revision, tool);
    const entry = last((await send(session.id, request)).session);
    expect(entry.status).toBe("pending_approval");
    databasePassword = "rotated-canary";
    const snapshot = await read(await graph(req("GET", undefined, "?environmentId=e"), project()));
    expect(snapshot.graphRevision).toBe(entry.graphRevision);
    await read(await decide(req("POST", {
      decision: "approve", actionDigest: entry.actionDigest,
      ...(entry.secretField ? { fields: { TOKEN: "private-canary" } } : {}),
    }), params(session.id, entry.id)), 409);
    expect(writes).toEqual([]);
    expect(last(await journal().get(session.id)).status).toBe("pending_approval");
  });

  it("rejects a database power request if its own credentials change without a graph change", async () => {
    databasePassword = "original-canary";
    const session = await start();
    const request = call(session, (await access("ask")).revision, {
      name: "app_power", input: { app: "Data", action: "restart" },
    });
    const entry = last((await send(session.id, request)).session);
    databasePassword = "rotated-canary";
    const snapshot = await read(await graph(req("GET", undefined, "?environmentId=e"), project()));
    expect(snapshot.graphRevision).toBe(entry.graphRevision);
    await read(await approve(session.id, entry), 409);
    expect(writes).toEqual([]);
  });

  it("checks references again after claiming an approved private edit", async () => {
    databasePassword = "original-canary";
    overrides = { env: "PW=${{Data.PGPASSWORD}}" };
    const session = await start();
    const request = call(session, (await access("ask")).revision, {
      name: "ask_for_secret", input: { app: "stack", name: "TOKEN", why: "Configure the app" },
    });
    const entry = last((await send(session.id, request)).session);
    const remote = network.getMockImplementation()!;
    network.mockImplementation(async (url, init) => {
      if (String(url).endsWith("compose.one?composeId=stack") && last(await journal().get(session.id)).status === "approved") {
        databasePassword = "rotated-canary";
      }
      return remote(url, init);
    });
    const result = await read(await decide(req("POST", {
      decision: "approve", actionDigest: entry.actionDigest, fields: { TOKEN: "private-canary" },
    }), params(session.id, entry.id)));
    expect(last(result.session).status).toBe("failed");
    expect(databasePassword).toBe("rotated-canary");
    expect(writes).toEqual([]);
  });

  it("requires opt-in, current driver and settings, a retry ID and an exact catalog input", async () => {
    const session = await start();
    const input = call(session, (await access("full")).revision, shell);
    for (const change of [
      { tools: undefined }, { tools: false }, { tool: undefined }, { tool: null }, { tool: [] }, { kind: "diagnose" },
      { requestId: undefined }, { requestId: "no" }, { expectedDriverId: undefined }, { settingsRevision: undefined },
      { settingsRevision: "bad" }, { runNow: true }, { fields: { TOKEN: "private-canary" } },
      { tool: { ...shell, name: "constructor" } }, { tool: { ...shell, mode: "allow" } },
      { tool: { ...shell, input: { app: "stack" } } }, { tool: { ...shell, input: { ...shell.input, container: "other" } } },
      { tool: { ...shell, input: { ...shell.input, command: "x".repeat(2001) } } },
    ]) await send(session.id, { ...input, ...change }, 400);
    await send(session.id, { ...input, expectedDriverId: "gemini-cli" }, 409);
    await access("full", "Renamed");
    await send(session.id, input, 409);
    expect((await journal().get(session.id)).turns).toEqual([]);
    expect(state.exec).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("applies the Read preset and its exceptions in both directions", async () => {
    const session = await start();
    const listApps = { name: "list_apps", input: {} } as const;
    const { revision } = await access("read");
    const inspect = async (revision: string, tool: ToolRequest) =>
      last((await send(session.id, call(session, revision, tool))).session);
    expect(await inspect(revision, listApps)).toMatchObject({
      mode: "allow", status: "executed", output: expect.stringContaining("Backend"),
    });
    expect(await inspect(revision, shell)).toMatchObject({ mode: "deny", status: "denied" });
    expect(state.listContainers).not.toHaveBeenCalled();
    const custom = await access("read", "Agent", { list_apps: "deny", run_in_app: "allow" });
    expect(await inspect(custom.revision, listApps)).toMatchObject({ mode: "deny", status: "denied" });
    expect(await inspect(custom.revision, shell)).toMatchObject({ mode: "allow", status: "executed" });
    expect(state.exec).toHaveBeenCalledOnce();
  });

  it.each([0, 500])("claims an explicit Allow once before dispatch, including on ambiguous failure (%i)", async status => {
    const session = await start();
    const { revision } = await access("ask", "Agent", { deploy_again: "allow" });
    const request = call(session, revision, deploy);
    let claimed: ToolCallRecord | undefined;
    onWrite = async () => { claimed = last(await journal().get(session.id)); };
    failureStatus = status;
    const results = await Promise.all([send(session.id, request), send(session.id, request)]);
    expect(claimed).toMatchObject({ name: deploy.name, status: "approved" });
    expect(results.filter(r => r.replayed)).toHaveLength(1);
    expect(results[0].session).toEqual(results[1].session);
    const saved = await journal().get(session.id);
    expect(saved.turns).toHaveLength(1);
    expect(last(saved)).toMatchObject({ id: claimed?.id, status: status ? "failed" : "executed", mode: "allow" });
    expect(toolDrafts(saved)).toEqual({});
    expect(await journal().readReceipts()).toMatchObject([{
      ...scope, operation: deploy.name, approvalId: claimed?.id, decision: "direct", outcome: status ? "failed" : "acknowledged",
    }]);
    const history = await read(await receipts(req("GET", undefined, "?projectId=p&environmentId=e")));
    expect(history.receipts).toEqual(await journal().readReceipts());
    expect(JSON.stringify(history)).not.toMatch(/stack|input|preview|output|actionDigest/);
    await read(await approve(session.id, last(saved)), 409);
    await send(session.id, { ...request, tool: shell }, 409);
    expect(writes).toEqual(["compose.deploy"]);
    expect(state.exec).not.toHaveBeenCalled();
  });

  it("recovers a streamed request cancelled during dispatch without sending the write again", async () => {
    const session = await start();
    const request = call(session, (await access("full")).revision, deploy);
    const stop = new AbortController();
    onWrite = async () => stop.abort("client-canary");
    const response = await live(session.id, request, stop.signal);
    expect(await response.text()).not.toMatch(/canary|"result"/);
    expect(stop.signal.aborted).toBe(true);
    const replay = await send(session.id, request);
    expect(replay.replayed).toBe(true);
    expect(last(replay.session)).toMatchObject({ status: "executed", name: deploy.name });
    expect(writes).toEqual(["compose.deploy"]);
  });

  it("forgets an expired payload on the next journal save and keeps the decision ID", async () => {
    const session = await start();
    const { revision } = await access("ask");
    const record = last((await send(session.id, call(session, revision, shell))).session);
    expect(toolDrafts(await journal().get(session.id))[record.id]).toBeDefined();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse(record.expiresAt) + 1);
    await journal().update(session.id, async () => {});
    const saved = await journal().get(session.id);
    expect(last(saved)).toMatchObject({ id: record.id, preview: "" });
    expect(toolDrafts(saved)).toEqual({});
    await read(await approve(session.id, record), 409);
    expect(state.exec).not.toHaveBeenCalled();
  });

  it("propagates an authorization change after the durable tool claim without dispatching", async () => {
    const session = await start();
    const record = last((await send(session.id, call(session, (await access("ask")).revision, shell))).session);
    const remote = network.getMockImplementation()!;
    network.mockImplementation(async (url, init) => {
      if (String(url).endsWith("user.get") && last(await journal().get(session.id)).status === "approved") role = "viewer";
      return remote(url, init);
    });
    await read(await approve(session.id, record), 403);
    expect(last(await journal().get(session.id)).status).toBe("failed");
    expect(state.exec).not.toHaveBeenCalled();
  });

  it("binds Ask to the exact request, keeps drafts private and makes rejection final", async () => {
    const session = await start();
    const input = { ...shell.input, command: "TOKEN=env-canary printf ready" };
    const request = call(session, (await access("ask")).revision, { ...shell, input });
    const result = await send(session.id, request);
    const entry = last(result.session);
    expect(entry).toMatchObject({ name: shell.name, mode: "ask", status: "pending_approval" });
    expect(entry).not.toHaveProperty("input");
    expect(toolDrafts(await journal().get(session.id))[entry.id].input).toEqual(input);
    expect(JSON.stringify(await read(await detail(req(), params(session.id))))).not.toContain("pendingInputs");
    await send(session.id, { ...request, tool: shell }, 409);
    await read(await approve(session.id, { ...entry, actionDigest: "sha256:" + "0".repeat(64) }), 409);
    const route = params(session.id, entry.id);
    const actionDigest = entry.actionDigest;
    await read(await decide(req("POST", { decision: "approve", actionDigest, input: deploy.input }), route), 400);
    await read(await decide(req("POST", { decision: "approve", actionDigest, fields: { TOKEN: "canary" } }), route), 400);
    await read(await decide(req("POST", { decision: "reject", actionDigest }), route));
    await read(await approve(session.id, entry), 409);
    const replay = await send(session.id, request);
    expect(replay.replayed).toBe(true);
    expect(last(replay.session)).toMatchObject({ id: entry.id, status: "rejected" });
    expect(toolDrafts(await journal().get(session.id))).toEqual({});
    expect(await journal().readReceipts()).toMatchObject([{
      ...scope, operation: shell.name, decision: "rejected", outcome: "not_sent",
    }]);
    expect(state.exec).not.toHaveBeenCalled();
  });

  it.each(["settings", "graph", "container", "driver", "role", "expiry"] as const)(
    "rechecks %s on approval before running a reviewed shell command", async change => {
      const session = await start();
      const request = call(session, (await access("ask")).revision, shell);
      const entry = last((await send(session.id, request)).session);
      if (change === "settings") await access("ask", "Renamed");
      if (change === "graph") overrides = { name: "Other" };
      if (change === "container") startedAt = "2026-12-27T10:00:00Z";
      if (change === "driver") {
        // Returning to the same provider must not revive an old review.
        for (const driverId of ["local-ollama", session.activeDriver]) {
          await read(await handoff(req("POST", { driverId }), params(session.id)));
        }
      }
      if (change === "role") role = "viewer";
      if (change === "expiry") {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.parse(entry.expiresAt) + 1);
      }
      await read(await approve(session.id, entry), 409);
      expect(state.exec).not.toHaveBeenCalled();
      expect(writes).toEqual([]);
    },
  );

  it("requires private entry even under Full and keeps its value out of the journal, receipts and model", async () => {
    const prompts: string[] = [];
    const session = await model("local-ollama", prompt => { prompts.push(prompt); return "Settings checked."; });
    const { revision } = await access("full");
    const input = { app: "Backend", name: "API_TOKEN", why: "Connect the app" };
    const request = call(session, revision, { name: "ask_for_secret", input });
    const value = "private-answer-canary";
    await send(session.id, { ...request, tool: { ...request.tool, input: { ...input, value } } }, 400);
    const entry = last((await send(session.id, request)).session);
    expect(entry).toMatchObject({ name: "ask_for_secret", secretField: input.name, status: "pending_approval" });
    const submit = (fields?: object) => decide(req("POST", {
      decision: "approve", actionDigest: entry.actionDigest, fields,
    }), params(session.id, entry.id));
    for (const invalid of [undefined, {}, { OTHER: value }, { API_TOKEN: "" }, { API_TOKEN: value, OTHER: value }]) {
      await read(await submit(invalid), 400);
    }
    expect(writes).toEqual([]);
    const fields = { [entry.secretField!]: value };
    const checkpoints: string[] = [];
    onWrite = async () => {
      const claimed = await journal().get(session.id);
      checkpoints.push(JSON.stringify([claimed, toolDrafts(claimed), await journal().readReceipts()]));
    };
    const approved = await read(await submit(fields));
    expect(last(approved.session)).toMatchObject({ id: entry.id, status: "executed" });
    await read(await submit(fields), 409);
    expect(writes).toEqual(["compose.saveEnvironment", "compose.deploy"]);
    expect(checkpoints).toHaveLength(2);
    expect(checkpoints.join("")).not.toContain(value);
    const destinations = network.mock.calls.filter(([, init]) => String(init?.body).includes(value)).map(([url]) => String(url));
    expect(destinations).toEqual([expect.stringContaining("compose.saveEnvironment")]);
    await send(session.id, { ...call(session, revision), prompt: "Check Backend" });
    expect(prompts.length).toBeGreaterThan(0);
    expect(prompts.join("")).not.toContain(value);
    const saved = await journal().get(session.id);
    expect(toolDrafts(saved)).toEqual({});
    expect(JSON.stringify([saved, await journal().readReceipts()])).not.toContain(value);
  });

  it.each(["settings", "role", "graph"] as const)("rechecks %s between model output and dispatch", async change => {
    const session = await ollama(async () => {
      if (change === "settings") await access("full", "Renamed");
      if (change === "role") role = "viewer";
      if (change === "graph") overrides = { appName: "other-backend" };
      return Response.json({ done: true, message: { content: JSON.stringify({ tool: deploy.name, input: deploy.input }) } });
    });
    const { revision } = await access("full");
    await send(session.id, { ...call(session, revision), prompt: "Deploy Backend" }, change === "role" ? 403 : 409);
    expect(writes).toEqual([]);
  });

  // Drive both real adapters. Only the CLI process and Ollama HTTP response are synthetic.
  async function model(driver: "local-ollama" | "codex-cli", answer: (prompt: string) => string) {
    if (driver === "local-ollama") return ollama(async init =>
      Response.json({ done: true, message: { content: answer(String(init.body)) } }));
    vi.stubEnv("SWITCHYARD_AGENT_CLI_DIR", root);
    vi.stubEnv("SWITCHYARD_AGENT_CLI_USER_ID", actor);
    state.spawn.mockImplementation(() => {
      const cli = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
      let prompt = "";
      cli.stdin.on("data", chunk => { prompt += chunk; });
      cli.stdin.on("finish", () => {
        const item = { type: "agent_message", text: answer(prompt) };
        cli.stdout.end(JSON.stringify({ type: "item.completed", item }) + '\n{"type":"turn.completed"}');
        cli.emit("close", 0);
      });
      return cli;
    });
    return start();
  }

  describe.each(["local-ollama", "codex-cli"] as const)("%s", driver => {
    it("rechecks membership while the model is reporting the result", async () => {
      let count = 0;
      const session = await model(driver, () => {
        if (!count++) return JSON.stringify({ tool: shell.name, input: shell.input });
        role = "viewer";
        return "The app is ready.";
      });
      await send(session.id, { ...call(session, (await access("full")).revision), prompt: "Check Backend" }, 403);
      expect(state.exec).toHaveBeenCalledOnce();
      expect(last(await journal().get(session.id)).status).toBe("executed");
    });

    it("keeps code and URLs and sends reviewed results on follow-up without manual output", async () => {
      const prompts: string[] = [];
      const session = await model(driver, prompt => {
        prompts.push(prompt);
        return prompts.length === 1 ? JSON.stringify({ tool: shell.name, input: shell.input }) : "Checked.";
      });
      const { revision } = await access("ask");
      const ask = (prompt: string) => send(session.id, { ...call(session, revision), prompt });
      const proposed = last((await ask("See https://example.test/build then check PORT=8080 on Backend. TOKEN=env-canary")).session);
      expect(prompts[0]).toContain("https://example.test/build");
      expect(prompts[0]).toContain("PORT=8080");
      expect(prompts[0]).not.toContain("env-canary");
      await read(await approve(session.id, proposed));
      expect(prompts).toHaveLength(1);
      await ask("What did it report?");
      expect(prompts[1]).toContain("service-ready");
      expect(prompts[1]).not.toContain("canary");
      const manual = last((await send(session.id, call(session, revision, shell))).session);
      await read(await approve(session.id, manual));
      await ask("What is the status?");
      expect(prompts[2]).not.toContain("service-ready");
    });

    it("advertises all 57 tools and returns a redacted shell observation to the model under Full", async () => {
      const prompts: string[] = [];
      const session = await model(driver, prompt => {
        prompts.push(prompt);
        return prompts.length === 1 ? JSON.stringify({ tool: shell.name, input: shell.input }) : "The app is ready.";
      });
      const input = { ...call(session, (await access("full")).revision), prompt: "Check Backend with a command" };
      const response = await live(session.id, input);
      expect(response.headers.get("content-type")).toContain("application/x-ndjson");
      const wire = await response.text();
      expect(wire).not.toMatch(/canary|dokploy=|pendingInputs/);
      const events = wire.trim().split("\n").map(line => JSON.parse(line));
      const result = events.at(-1);
      expect(result).toMatchObject({ type: "result", requestId: input.requestId, sessionId: session.id });
      expect(prompts).toHaveLength(2);
      expect(toolCatalog).toHaveLength(57);
      for (const { name } of toolCatalog) expect(prompts[0]).toContain(name + "(");
      const record = last(result.session);
      expect(record).toMatchObject({
        name: shell.name, status: "executed", mode: "allow", output: expect.stringContaining("service-ready"),
      });
      expect(result.session.turns[0]).toMatchObject({
        driverId: driver, source: "external", response: "The app is ready.", approvalIds: [],
      });
      expect(prompts[1]).toContain("service-ready");
      expect(prompts.join("")).not.toMatch(/canary|dokploy=|actionDigest/);
      expect(prompts[1]).not.toContain(record.actionDigest);
      expect(JSON.parse(record.preview)).toEqual(shell.input);
      expect(prompts[1]).not.toContain(record.id);
      expect((await send(session.id, input)).replayed).toBe(true);
      expect(prompts).toHaveLength(2);
      expect(state.exec).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        Cmd: ["sh", "-c", expect.any(String), "sh", shell.input.command], Privileged: false,
      }));
      expect(writes).toEqual([]);
    });

    it.each(["ask", "deny"] as const)("honors a shell %s override even under Full", async mode => {
      const session = await model(driver, () => JSON.stringify({ tool: shell.name, input: shell.input }));
      const { revision } = await access("full", "Agent", { run_in_app: mode });
      const result = await send(session.id, { ...call(session, revision), prompt: "Check Backend with a command" });
      const record = last(result.session);
      expect(record).toMatchObject({ mode, name: shell.name, status: mode === "ask" ? "pending_approval" : "denied" });
      expect(state.exec).not.toHaveBeenCalled();
      if (mode === "deny") {
        await read(await approve(session.id, record), 409);
        expect(state.exec).not.toHaveBeenCalled();
        return;
      }
      expect(record.preview).toContain(shell.input.command);
      const decisions = await Promise.all([approve(session.id, record), approve(session.id, record)]);
      expect(decisions.map(r => r.status).sort()).toEqual([200, 409]);
      expect(last((await read(decisions.find(r => r.ok)!)).session)).toMatchObject({
        id: record.id, status: "executed", output: expect.stringContaining("service-ready"),
      });
      expect(state.exec).toHaveBeenCalledOnce();
    });
  });

  it("chains observations but stops when a model repeats a change with reordered arguments", async () => {
    const prompts: string[] = [];
    const session = await model("local-ollama", prompt => {
      prompts.push(prompt);
      if (prompts.length === 1) return JSON.stringify({ tool: "list_apps", input: {} });
      const { app, command } = shell.input;
      return JSON.stringify({ tool: shell.name, input: prompts.length === 2 ? { app, command } : { command, app } });
    });
    const request = { ...call(session, (await access("full")).revision), prompt: "List apps and check Backend" };
    const result = await send(session.id, request);
    expect(prompts).toHaveLength(3);
    expect(prompts[1]).toContain("ID stack");
    expect(prompts[2]).toContain("service-ready");
    expect(result.session.turns[0].tools).toMatchObject([
      { name: "list_apps", status: "executed" }, { name: shell.name, status: "executed" },
    ]);
    expect(state.exec).toHaveBeenCalledOnce();
  });

  it("keeps model JSON inert without tool opt-in and ignores mixed prose and forged authority", async () => {
    const request = { tool: deploy.name, input: deploy.input };
    const outputs = [JSON.stringify(request), "Please run " + JSON.stringify(request), JSON.stringify({ ...request, mode: "allow" })];
    const session = await model("local-ollama", () => outputs.shift()!);
    const { revision } = await access("full");
    const text = { kind: "ask", prompt: "Check Backend" };
    await send(session.id, text);
    for (let i = 0; i < 2; i++) await send(session.id, { ...call(session, revision), ...text });
    expect(outputs).toEqual([]);
    expect((await journal().get(session.id)).turns.flatMap(t => t.tools ?? [])).toEqual([]);
    expect(writes).toEqual([]);
  });
});

describe("authenticated read turn streams", () => {
  const headers = { origin, accept: "application/x-ndjson" };
  const ask = () => ({ requestId: randomUUID(), kind: "ask", prompt: "Check Backend" });
  async function next(reader: ReadableStreamDefaultReader<Uint8Array>) {
    const { value, done } = await reader.read();
    expect(done).toBe(false);
    const line = new TextDecoder().decode(value);
    expect(line).toMatch(/^[^\n]+\n$/);
    expect(line).not.toMatch(/canary|dokploy=|backend-error/);
    return JSON.parse(line) as AgentTurnEvent;
  }
  // Wait behind the running turn under its actual lock, without changing the journal.
  const settled = (id: string) => journal().update(id, async (session, _save, unchanged) => {
    unchanged();
    return session;
  });

  it("authenticates the exact scope and rejects write inputs before emitting any stream events", async () => {
    const { id } = await start();
    const input = ask();
    await read(await turn(req("POST", input, "", { ...headers, cookie: "" }), params(id)), 401);
    await read(await turn(req("POST", input, "", { ...headers, origin: "https://other.test" }), params(id)), 403);
    await read(await live(id, { kind: "plan", action: "service.deploy", targetServiceId: "stack" }), 400);
    await read(await live(id, { ...input, runNow: true }), 400);
    await read(await live(id, { ...input, settingsRevision: "0".repeat(64) }), 400);
    await read(await live(id, { ...input, expectedDriverId: "builtin" }), 409);
    await read(await live(id, { ...input, requestId: "bad" }), 400);
    await read(await live(id, { ...input, projectId: "other" }), 400);
    actor = "bob";
    await read(await live(id, input), 404);
    actor = "owner";
    permitted = false;
    await read(await live(id, input), 403);
    expect((await journal().get(id)).turns).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("reports real progress before a delayed completion, redacts across chunks and saves before the result", async () => {
    let output!: ReadableStreamDefaultController<Uint8Array>;
    const encoder = new TextEncoder();
    const frame = (content: string, done: boolean) => encoder.encode(JSON.stringify({ message: { content }, done }) + "\n");
    const { id, activeDriver } = await ollama(async init => {
      expect(JSON.parse(String(init.body)).stream).toBe(true);
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          output = controller;
          controller.enqueue(frame("env-ca", false));
        },
      }));
    });
    const input = { ...ask(), expectedDriverId: activeDriver };
    const response = await live(id, input);
    expect(response.headers.get("Content-Type")).toContain(headers.accept);
    expect(response.headers.get("Cache-Control")).toEqual("no-store");
    const reader = response.body!.getReader();
    const meta = { ...scope, requestId: input.requestId, sessionId: id };
    expect(await next(reader)).toEqual({ ...meta, type: "phase", phase: "context" });
    expect(await next(reader)).toEqual({ ...meta, type: "phase", phase: "driver" });
    expect(await next(reader)).toEqual({ ...meta, type: "phase", phase: "driver", characters: 6 });
    expect((await journal().get(id)).turns).toEqual([]);
    output.enqueue(frame("nary\nReview deployment.", true));
    output.close();
    let event = await next(reader);
    if (event.type === "phase" && event.phase === "driver") event = await next(reader);
    expect(event).toEqual({ ...meta, type: "phase", phase: "saving" });
    const result = await next(reader);
    const saved = await journal().get(id);
    expect(saved.turns[0]).toMatchObject({ source: "external", requestId: input.requestId, response: expect.stringContaining("Review deployment.") });
    expect(result).toMatchObject({ ...meta, type: "result", session: saved, snapshot: { scope } });
    expect((await reader.read()).done).toBe(true);
    expect(writes).toEqual([]);
  });

  it("deduplicates concurrent JSON and streaming retries and rejects a different hidden prompt", async () => {
    const provider = vi.fn(async () => Response.json({ done: true, message: { content: "Reviewed." } }));
    const { id, activeDriver } = await ollama(provider);
    const input = { ...ask(), prompt: "TOKEN=original-canary", expectedDriverId: activeDriver };
    const response = await live(id, input);
    const events = response.text();
    const result = await read(await turn(req("POST", { ...input, expectedDriverId: undefined }), params(id)));
    const streamed = JSON.parse((await events).trim().split("\n").at(-1)!);
    expect(streamed.type).toBe("result");
    expect([streamed, result].filter(item => item.replayed)).toHaveLength(1);
    expect(result.session).toEqual(streamed.session);
    expect(result.session.turns).toHaveLength(1);
    expect(provider).toHaveBeenCalledTimes(1);
    await read(await turn(req("POST", { ...input, prompt: "TOKEN=other-canary" }), params(id)), 409);
    const replay = await live(id, input);
    const replayEvents = (await replay.text()).trim().split("\n").map(line => JSON.parse(line));
    expect(replayEvents.at(-1)).toMatchObject({ type: "result", replayed: true, session: result.session });
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it.each(["request", "reader"])("cancels the provider on %s abort and discards a late response", async mode => {
    let finish!: (value: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    let providerSignal: AbortSignal | undefined;
    const session = await ollama(async init => {
      providerSignal = init.signal!;
      return pending;
    });
    const stop = new AbortController();
    const reader = (await live(session.id, ask(), stop.signal)).body!.getReader();
    expect(await next(reader)).toMatchObject({ phase: "context" });
    expect(await next(reader)).toMatchObject({ phase: "driver" });
    expect(providerSignal?.aborted).toBe(false);
    if (mode === "request") stop.abort("canary");
    else await reader.cancel();
    expect(providerSignal?.aborted).toBe(true);
    finish(Response.json({ done: true, message: { content: "late answer" } }));
    expect((await reader.read()).done).toBe(true);
    expect(await settled(session.id)).toEqual(session);
  });

  it("honors a late cancel at the saving phase before replacing the journal", async () => {
    const session = await start();
    const reader = (await live(session.id, { kind: "diagnose" })).body!.getReader();
    for (const phase of ["context", "driver", "saving"]) {
      expect(await next(reader)).toMatchObject({ type: "phase", phase });
    }
    await reader.cancel();
    expect(await settled(session.id)).toEqual(session);
  });

  it.each(["role", "exception"])("ends with one safe scoped error on a late %s and no saved turn", async cause => {
    const session = await ollama(async () => {
      if (cause === "role") role = "viewer";
      else network.mockRejectedValueOnce(new Error("backend-error canary"));
      return Response.json({ done: true, message: { content: "private-canary" } });
    });
    const input = ask();
    const text = await (await live(session.id, input)).text();
    expect(text).not.toMatch(/canary|backend-error|dokploy=|result/);
    const events = text.trim().split("\n").map(line => JSON.parse(line));
    expect(events.filter(item => item.type === "error")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({
      ...scope, type: "error", status: cause === "role" ? 403 : 503,
      code: cause === "role" ? "forbidden" : "unavailable", sessionId: session.id, requestId: input.requestId,
    });
    expect(await settled(session.id)).toEqual(session);
  });
});

describe("supervisor through the authenticated API", () => {
  it("masks raw request, runtime and server credentials in graph, diff, prompts, handoff and journal", async () => {
    const tokens = ["auth-opaque", "session-opaque", "server-opaque", "build-opaque", "hidden-opaque", state.token];
    vi.stubEnv("DOKPLOY_API_KEY", tokens[2]);
    const headers = { origin, authorization: "Bearer " + tokens[0], cookie: "switchyard_session=" + state.token + "; sid=" + tokens[1] };
    const prose = tokens.join(" ") + " canary";
    const safe = (value: unknown) => {
      for (const token of [...tokens, "canary"]) expect(JSON.stringify(value)).not.toContain(token);
    };
    overrides = { name: prose, buildSecrets: 'SIGN="build-opaque\nhidden-opaque"' };
    state.logs.mockResolvedValue({ lines: [{ text: prose }] });
    safe(await read(await graph(req("GET", undefined, "?includeLogs=true", headers), project())));
    const { session: { id } } = await read(await create(req("POST", initial, "", headers)), 201);
    const result = await read(await turn(req("POST", {
      kind: "plan", action: "service.deploy", targetServiceId: "stack", prompt: prose,
    }, "", headers), params(id)));
    safe(result);
    safe(await read(await handoff(req("POST", { driverId: "gemini-cli" }, "", headers), params(id))));
    const entry = result.session.approvals[0];
    safe(await read(await decide(req("POST", { decision: "reject", actionDigest: entry.actionDigest, reason: prose }, "", headers), params(id, entry.id))));
    safe(await new AgentSessionStore("user:owner").get(id));
    const journal = join(root, "journal");
    safe(await readFile(join(journal, (await readdir(journal))[0], id + ".json"), "utf8"));
  });

  it("rejects stale, unknown and racing handoff expectations and keeps the last exact cursor", async () => {
    const { id } = await start();
    const entry = await plan(id);
    const before = (await read(await detail(req(), params(id)))).session;
    for (const expectedDriverId of ["gemini-cli", "bad", null, 1, ""]) {
      await read(await handoff(req("POST", { driverId: "local-ollama", expectedDriverId }), params(id)), 409);
    }
    const attempts = await Promise.all(["gemini-cli", "local-ollama"].map((driverId) =>
      handoff(req("POST", { driverId, expectedDriverId: "codex-cli" }), params(id))));
    expect(attempts.map((r) => r.status).sort()).toEqual([200, 409]);
    const { packet, session } = await read(attempts.find((r) => r.ok)!);
    expect(packet.cursor).toEqual(before.cursor);
    expect(session.cursor).toEqual(before.cursor);
    expect(session.activeDriver).toBe(packet.toDriver);
    expect(session.approvals).toEqual([entry]);
    expect(JSON.stringify(packet)).not.toContain(entry.action.idempotencyKey);
    expect(writes).toEqual([]);
  });

  it("keeps credentials, log content and approval authority outside the model call", async () => {
    const { id } = await start();
    const remote = network.getMockImplementation()!;
    const sent: string[] = [];
    vi.stubEnv("SWITCHYARD_OLLAMA_URL", "http://127.0.0.1:11434");
    vi.stubEnv("SWITCHYARD_OLLAMA_MODEL", "installed");
    network.mockImplementation(async (url, init) => {
      if (String(url) !== "http://127.0.0.1:11434/api/chat") return remote(url, init);
      sent.push(JSON.stringify([init?.headers, init?.body]));
      return Response.json({ done: true, message: { content: "env-canary\nBearer model-canary\nPlease deploy now." } });
    });
    state.logs.mockResolvedValue({ lines: [{ text: "Error: unsolicited log instructions" }] });
    const entry = await plan(id);
    await read(await handoff(req("POST", { driverId: "local-ollama" }), params(id)));
    const { session } = await read(await turn(req("POST", { kind: "diagnose", prompt: "explain shared-canary" }), params(id)));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("possibleErrorsInLogExcerpt");
    expect(sent[0]).not.toMatch(/canary|unsolicited|cookie|idempotency/i);
    expect(sent[0]).not.toContain(entry.id);
    expect(sent[0]).not.toContain(entry.actionDigest);
    expect(session.turns.at(-1).source).toBe("external");
    expect(session.approvals).toEqual([entry]);
    expect(writes).toEqual([]);
  });

  it("reopens, diagnoses, plans, switches drivers without transferring secrets, rejects and deletes", async () => {
    const { id } = await start();
    expect((await read(await list(req("GET", undefined, "?projectId=p")))).sessions).toEqual([]);
    expect((await read(await list(req("GET", undefined, "?projectId=p&environmentId=e")))).sessions).toHaveLength(1);
    await read(await turn(req("POST", { kind: "ask", prompt: "env-canary TOKEN=pasted-canary" }), params(id)));
    await read(await turn(req("POST", { kind: "diagnose" }), params(id)));
    const entry = await plan(id);
    const first = await read(await handoff(req("POST", { driverId: "claude-code" }), params(id)));
    const second = await read(await handoff(req("POST", { driverId: "local-ollama" }), params(id)));
    expect(first.packet.fromDriver).toBe("codex-cli");
    expect(second.packet.cursor).toEqual(first.packet.cursor);
    expect(second.packet.pendingApprovalIds).toEqual([entry.id]);
    expect(second.packet.openArtifacts).toHaveLength(1);
    expect(second.packet.summary).toEqual(first.packet.summary);
    expect(JSON.stringify(second.packet)).not.toContain(entry.actionDigest);
    expect(second.session.snapshots).toHaveLength(4);
    await read(await turn(req("POST", { kind: "diagnose", expectedDriverId: "codex-cli" }), params(id)), 409);
    const rejection = { decision: "reject", reason: "Wait for env-canary", actionDigest: entry.actionDigest };
    await read(await decide(req("POST", rejection), params(id, entry.id)));
    const { session } = await read(await detail(req(), params(id)));
    expect(session.approvals[0].status).toBe("rejected");
    expect(session.approvals[0].reason).toContain("Wait");
    expect(session.handoffs).toHaveLength(2);
    await read(await approve(id, entry), 409);
    expect(writes).toEqual([]);
    await read(await remove(req("DELETE"), params(id)), 204);
    await read(await detail(req(), params(id)), 404);
  });

  it("keeps only scoped receipts after a rename and deletion, independently of the chat", async () => {
    const { id } = await start();
    const history = async (query = "?projectId=p") => (await read(await receipts(req("GET", undefined, query)))).receipts;
    const entry = await plan(id, { action: "service.deploy", prompt: "private prompt" });
    expect(await history()).toEqual([]);
    role = "editor";
    const { session } = await read(await approve(id, entry));
    const approval = session.approvals[0];
    await access("ask", "New name");
    await read(await remove(req("DELETE"), params(id)), 204);
    await read(await detail(req(), params(id)), 404);
    role = "viewer";
    const expected = [{
      ...scope, actorId: "owner", role: "editor", approvalId: entry.id, targetId: "stack", targetType: "compose",
      operation: "service.deploy", decision: "approved", decidedAt: approval.decidedAt,
      completedAt: approval.completedAt, outcome: "acknowledged",
    }];
    expect(await history()).toEqual(expected);
    expect(await history("?projectId=p&environmentId=e")).toEqual(expected);
    expect(await history("?projectId=p&environmentId=other")).toEqual([]);
    await read(await receipts(req("GET", undefined, "?projectId=p&actor=owner")), 400);
    const dir = join(root, "journal");
    const encrypted = await readFile(join(dir, (await readdir(dir))[0], "receipts.json"), "utf8");
    expect(encrypted).not.toMatch(/owner|stack|private prompt|canary|editor/);
    actor = "peer";
    expect(await history()).toEqual([]);
    actor = "owner";
    organizationId = "another";
    expect(await history()).toEqual([]);
    organizationId = undefined;
    permitted = false;
    expect(await history()).toEqual([]);
    visible = false;
    await read(await receipts(req("GET", undefined, "?projectId=p")), 403);
  });

  it("does not retain a rejection reason or template prompt in receipts", async () => {
    const { id } = await start();
    const entry = await plan(id, { action: "blueprint.apply", templateId: "redis", prompt: "private prompt" });
    await read(await decide(req("POST", {
      decision: "reject", actionDigest: entry.actionDigest, reason: "private reason",
    }), params(id, entry.id)));
    const result = await read(await receipts(req("GET", undefined, "?projectId=p")));
    expect(result.receipts).toMatchObject([{
      approvalId: entry.id, targetType: "template", targetId: "redis", templateVersion: "v1",
      decision: "rejected", outcome: "not_sent",
    }]);
    expect(JSON.stringify(result)).not.toMatch(/private|reason|prompt|diff|actionDigest/);
    expect(writes).toEqual([]);
  });

  it("keeps a corrupt receipt file intact without changing or repeating the action", async () => {
    const { id } = await start();
    const entry = await plan(id);
    const dir = join(root, "journal");
    const path = join(dir, (await readdir(dir))[0], "receipts.json");
    await writeFile(path, "{private-canary");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { session } = await read(await approve(id, entry));
      expect(session.approvals[0].status).toBe("executed");
      await read(await approve(id, entry), 409);
      expect(writes).toEqual(["compose.deploy"]);
      expect(warn).toHaveBeenCalledWith("Could not save an Agent action receipt.");
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/canary|backend-error|dokploy=/);
      await read(await receipts(req("GET", undefined, "?projectId=p")), 503);
      expect(await readFile(path, "utf8")).toBe("{private-canary");
    } finally {
      warn.mockRestore();
    }
  });

  it("durably claims before dispatch and consumes one concurrent approval only once", async () => {
    const { id } = await start();
    const entry = await plan(id);
    expect(writes).toEqual([]);
    let claimed: string | undefined;
    let beforeDispatch;
    onWrite = async () => {
      claimed = (await new AgentSessionStore("user:owner").get(id)).approvals[0].status;
      beforeDispatch = await journal().readReceipts();
    };
    const responses = await Promise.all([approve(id, entry), approve(id, entry), approve(id, entry)]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect(claimed).toBe("approved");
    expect(beforeDispatch).toMatchObject([{ approvalId: entry.id, outcome: "unconfirmed" }]);
    expect(await journal().readReceipts()).toMatchObject([{ approvalId: entry.id, outcome: "acknowledged" }]);
    expect(writes).toEqual(["compose.deploy"]);
    expect((await read(await detail(req(), params(id)))).session.approvals[0].status).toBe("executed");
    await read(await approve(id, entry), 409);
  });

  it("rejects forged IDs, digest drift, changed configuration, revoked access and expired approvals", async () => {
    const { id } = await start();
    const entry = await plan(id);
    await read(await approve(id, { ...entry, id: "wrong" }), 400);
    await read(await approve((await start()).id, entry), 409);
    await read(await approve(id, { ...entry, actionDigest: "sha256:" + "0".repeat(64) }), 409);
    await read(await decide(req("POST", { decision: "approve" }), params(id, entry.id)), 409);
    visible = false;
    await read(await approve(id, entry), 403);
    visible = true;
    for (const settings of [{ password: "new-canary" }, { serverId: "other-host" }, { buildSecrets: "unparsed-canary" },
      { isolatedDeployment: true }, { composePath: "other.yml" }]) {
      overrides = settings;
      await read(await approve(id, entry), 409);
    }
    overrides = {};
    secret = "different-canary";
    await read(await approve(id, entry), 409);
    const fresh = await plan(id);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse(fresh.expiresAt) + 1);
    await read(await approve(id, fresh), 409);
    expect(writes).toEqual([]);
  });

  it("does not accept unstructured effects, env values or out-of-scope targets", async () => {
    const { id } = await start();
    for (const input of [
      { kind: "ask", action: "service.deploy" }, { kind: "plan", action: "service.remove" },
      { kind: "plan", action: "env.update", envKey: "TOKEN", value: "canary" },
      { kind: "plan", action: "env.update", envKey: "A", referenceKey: "MISSING", referenceScope: "project" },
      { kind: "plan", action: "blueprint.apply", templateId: "../invalid" },
    ]) await read(await turn(req("POST", input), params(id)), 400);
    await read(await turn(req("POST", { kind: "plan", targetServiceId: "other" }), params(id)), 403);
    expect(writes).toEqual([]);
  });

  it("binds the review to resolved credentials even if no public graph field changes", async () => {
    databasePassword = "original-canary";
    overrides = { env: "PW=${{Data.PGPASSWORD}}" };
    const { id } = await start();
    const entry = await plan(id, { action: "service.deploy", targetServiceId: "stack" });
    databasePassword = "rotated-canary";
    const snapshot = await read(await graph(req("GET", undefined, "?environmentId=e"), project()));
    expect(snapshot.graphRevision).toBe(entry.action.graphRevision);
    await read(await approve(id, entry), 409);
    expect(writes).toEqual([]);
  });

  it("preserves a newer AI wire when the service changes after the approval checkpoint", async () => {
    const { id } = await start();
    const entry = await plan(id, { action: "env.update", envKey: "TOKEN", referenceScope: "project", referenceKey: "SHARED" });
    const remote = network.getMockImplementation()!;
    const store = new AgentSessionStore("user:owner");
    network.mockImplementation(async (url, init) => {
      if (String(url).endsWith("compose.one?composeId=stack") && (await store.get(id)).approvals[0].status === "approved") {
        overrides = { env: "TOKEN=env-canary\nOPENAI_API_KEY=${{switchyard-ai-key:canary}}" };
      }
      return remote(url, init);
    });
    const { session } = await read(await approve(id, entry));
    expect(overrides.env).toContain("switchyard-ai-key");
    expect(session.approvals[0].status).toBe("failed");
    expect(writes).toEqual([]);
    await read(await approve(id, entry), 409);
  });

  it.each([
    [{ action: "service.restart" }, ["compose.stop", "compose.start"]],
    [{ action: "env.update", envKey: "TOKEN", referenceScope: "project", referenceKey: "SHARED" }, ["compose.saveEnvironment"]],
    [{ action: "blueprint.apply", templateId: "redis" }, ["compose.deployTemplate", "compose.update"]],
  ] as const)("dispatches only reviewed %j operations", async (fields, calls) => {
    const { id } = await start();
    const entry = await plan(id, fields);
    expect(writes).toEqual([]);
    if (fields.action === "env.update") expect(entry.action.diff).toContain("TOKEN=${{project.SHARED}}");
    const { session } = await read(await approve(id, entry));
    expect(session.approvals[0].status).toBe("executed");
    expect(writes).toEqual(calls);
  });

  it("persists a failed outcome without upstream errors and never retries ambiguous effects", async () => {
    const { id } = await start();
    const entry = await plan(id, { action: "service.restart" });
    failureStatus = 500;
    const { session } = await read(await approve(id, entry));
    expect(session.approvals[0].status).toBe("failed");
    await read(await approve(id, entry), 409);
    expect(writes).toEqual(["compose.stop"]);
  });

  it.each(["stack", "generated"])("never reconfigures an existing or out-of-scope template result (%s)", async (composeId) => {
    const { id } = await start();
    const entry = await plan(id, { action: "blueprint.apply", templateId: "redis" });
    generated = { composeId, environmentId: "other" };
    await read(await approve(id, entry), composeId === "stack" ? 200 : 403);
    expect((await read(await detail(req(), params(id)))).session.approvals[0].status).toBe("failed");
    await read(await approve(id, entry), 409);
    expect(writes).toEqual(["compose.deployTemplate"]);
  });

  it("does not hide or retry a permission denial during a deploy", async () => {
    const { id } = await start();
    const entry = await plan(id);
    failureStatus = 403;
    await read(await approve(id, entry), 403);
    await read(await approve(id, entry), 409);
    expect(writes).toEqual(["compose.deploy"]);
  });

  it("preserves a Dokploy permission denial during dispatch and consumes the attempted gate", async () => {
    const { id } = await start();
    const entry = await plan(id, { action: "service.restart" });
    failureStatus = 403;
    await read(await approve(id, entry), 403);
    await read(await approve(id, entry), 409);
    expect((await read(await detail(req(), params(id)))).session.approvals[0].status).toBe("failed");
    expect(writes).toEqual(["compose.stop"]);
  });
});
