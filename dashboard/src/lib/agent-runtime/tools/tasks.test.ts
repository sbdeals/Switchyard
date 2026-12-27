import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as createChat } from "@/app/api/agent-sessions/route";
import { POST as sendTurn } from "@/app/api/agent-sessions/[id]/turns/route";
import { logoutAction } from "@/app/login/actions";
import { listScopes, readState } from "../../platform/state";
import { sealSession, SESSION_COOKIE } from "../../session";
import { readAgentSettings, writeAgentSettings } from "../preferences";
import { AgentSessionStore } from "../store";
import { AgentSupervisor } from "../supervisor";
import type { TurnRequest } from "../types";
import type { ToolContext } from "./contract";
import { forgetTaskSession, taskSessionCurrent } from "./task-sessions";
import { rememberTaskSession, runDueTasks, TASK_NAMESPACE, taskStamp, taskTools } from "./tasks";

const agent = { create: vi.fn(), turn: vi.fn() };
vi.mock("server-only", () => ({}));
vi.mock("../../docker", () => ({ listRuntimeStates: vi.fn(), readDeploymentRuntimeLogs: vi.fn() }));
const cookieStore = vi.hoisted(() => vi.fn());
vi.mock("next/headers", () => ({ cookies: cookieStore, headers: async () => new Headers() }));

const cursor = { snapshotId: "a", viewId: "a", sequence: 1, policyRevision: "1", graphRevision: "1" };
const target = { projectId: "project", environmentId: "prod" };
function context(actorId: string = randomUUID(), scope = target): ToolContext {
  return {
    ...scope, actorId, organizationId: "org", role: "editor", projectName: "Shop", driverId: "local-ollama",
    sessionId: randomUUID(), callId: randomUUID(), signal: new AbortController().signal,
    snapshot: {
      ...cursor, scope, cursor, logs: [], services: [], edges: [], asOf: new Date().toISOString(),
      pendingChanges: { status: "unavailable", count: null },
    },
    service() { throw new Error("No services"); }, environment: () => scope.environmentId,
    fields: {}, requestStatus: () => undefined, redact: value => value.replaceAll("private-canary", "[REDACTED]"),
  };
}

const once = { title: "Daily summary", task: "Find failed deployments.", every: "once", at: "10:00", on: "2028-02-01" };
const now = Date.parse("2028-02-01T09:59:00Z");
const due = now + 60_000;
const hour = 3_600_000;
const request = (token: string) => new Request("https://dashboard.test/", { headers: { cookie: SESSION_COOKIE + "=" + token } });
const freshToken = () => sealSession({ email: "owner@example.test", dokployCookie: "dokploy=canary" });

let ctx: ToolContext;
let root: string;
let actor: string;
let role: string;
let org: string;
let visible: boolean;
let revoked: boolean;
const network = vi.fn<typeof fetch>();
const list = async (context = ctx) => (await taskTools.planned_tasks({}, context)).text;
function login(token = freshToken()) {
  rememberTaskSession(ctx.actorId, ctx.organizationId, request(token));
  return token;
}

async function schedule(data: Record<string, unknown> = once) {
  const existing = await listScopes(TASK_NAMESPACE);
  await taskTools.plan_task(data, ctx);
  const scope = (await listScopes(TASK_NAMESPACE)).find(scope => !existing.includes(scope));
  if (!scope) throw new Error("Expected a new account scope.");
  return scope;
}

beforeEach(async () => {
  cookieStore.mockImplementation(() => { throw new Error("Unexpected ambient credentials"); });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  root = await mkdtemp(join(tmpdir(), "scheduled-agent-"));
  vi.stubEnv("SWITCHYARD_AGENT_SESSIONS_DIR", join(root, "chats"));
  vi.stubEnv("SWITCHYARD_PENDING_CHANGES_DIR", join(root, "pending"));
  vi.stubEnv("SWITCHYARD_OPENAI_API_KEY", "");
  vi.stubEnv("SWITCHYARD_STORE_URL", "");
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-key");
  ctx = context();
  actor = ctx.actorId;
  role = ctx.role;
  org = "org";
  visible = true;
  revoked = false;
  vi.stubGlobal("fetch", network.mockImplementation(async (url, init) => {
    if (new Headers(init?.headers).get("cookie") !== "dokploy=canary") throw new Error("Wrong credential");
    if (revoked) return new Response(null, { status: 401 });
    const path = String(url).split("/api/")[1];
    if (path === "project.all") return Response.json(visible ? [{
      projectId: "project", name: "Shop", organizationId: org, environments: [{ environmentId: "prod", name: "Prod" }],
    }] : []);
    if (path.startsWith("environment.one?")) return Response.json({ env: "" });
    if (path === "user.get") return Response.json({ userId: actor, organizationId: org, role });
    throw new Error("Unexpected request");
  }));
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("scheduled Agent conversations", () => {
  it.each([false, true])("rechecks sign-in between the scheduled model call and tool dispatch (logout = %s)", async logout => {
    const previousScopes = await listScopes(TASK_NAMESPACE);
    const token = freshToken();
    const backend = network.getMockImplementation()!;
    vi.stubEnv("SWITCHYARD_OLLAMA_URL", "http://127.0.0.1:11434");
    vi.stubEnv("SWITCHYARD_OLLAMA_MODEL", "test-model");
    const prompts: string[] = [];
    network.mockImplementation(async (url, init) => {
      if (String(url) !== "http://127.0.0.1:11434/api/chat") return backend(url, init);
      prompts.push(String(init?.body));
      if (logout) forgetTaskSession(token, now);
      const content = prompts.length === 1 ? JSON.stringify({ tool: "planned_tasks", input: {} }) : "One task found.";
      return Response.json({ done: true, message: { content } });
    });
    const store = new AgentSessionStore(JSON.stringify([org, "user:" + actor]));
    const current = await readAgentSettings(store, target.projectId, true);
    const { revision } = await writeAgentSettings(store, target.projectId, true, {
      name: "Agent", access: "ask", toolRules: { plan_task: "allow" }, revision: current.revision,
    });
    const origin = "https://dashboard.test";
    const post = (data: object) => new Request(origin + "/api/agent-sessions", {
      method: "POST", headers: { origin, "Content-Type": "application/json", cookie: SESSION_COOKIE + "=" + token },
      body: JSON.stringify(data),
    });
    const created = await createChat(post({ ...target, driverId: ctx.driverId }));
    expect(created.status).toBe(201);
    const { session: { id } } = await created.json();
    const result = await sendTurn(post({
      kind: "ask", tools: true, expectedDriverId: ctx.driverId, settingsRevision: revision, requestId: randomUUID(),
      tool: { name: "plan_task", input: { ...once, task: "Report my planned tasks." } },
    }), { params: Promise.resolve({ id }) });
    expect(result.status).toBe(200);
    expect((await store.get(id)).turns[0].tools?.[0]).toMatchObject({ name: "plan_task", status: "executed" });
    vi.setSystemTime(due);
    const scopes = (await listScopes(TASK_NAMESPACE)).filter(scope => !previousScopes.includes(scope));
    expect(scopes).toHaveLength(1);
    await runDueTasks(scopes[0]);
    const saved = (await store.list(target)).find(chat => chat.id !== id);
    if (logout) {
      expect(prompts).toHaveLength(1);
      expect(saved?.turns.flatMap(turn => turn.tools ?? [])).toEqual([]);
      expect(taskSessionCurrent(actor, org, request(token))).toBe(false);
      expect(await list()).toContain("access denied");
      return;
    }
    expect(saved?.turns[0]).toMatchObject({
      driverId: ctx.driverId, response: "One task found.", source: "external",
      tools: [expect.objectContaining({ name: "planned_tasks", status: "executed" })],
    });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("Report my planned tasks.");
    expect(prompts[1]).toContain("no further runs");
    expect(prompts.join("")).not.toMatch(/canary|dokploy=/);
    expect(prompts.join("")).not.toContain(token);
    expect(await list()).toContain("answered");
  });
});

describe("planned tasks", () => {
  beforeEach(() => {
    vi.spyOn(AgentSupervisor.prototype, "create").mockImplementation(agent.create);
    vi.spyOn(AgentSupervisor.prototype, "turn").mockImplementation(agent.turn);
    agent.create.mockResolvedValue({ session: { id: "new-chat" } });
    agent.turn.mockImplementation(async (_id: string, input: TurnRequest) => ({ session: { turns: [{
      requestId: input.requestId, driverId: input.expectedDriverId, source: "external",
    }] } }));
  });

  it("isolates the actor, organization, project and environment and refuses unapproved input", async () => {
    await schedule();
    expect(await list()).toContain("Daily summary");
    expect(await list()).not.toContain(once.task);
    for (const other of [
      context(), { ...ctx, organizationId: "elsewhere" },
      context(actor, { ...target, projectId: "new" }), context(actor, { ...target, environmentId: "dev" }),
    ]) {
      expect(await list(other)).not.toContain("Daily summary");
      await expect(taskTools.cancel_task({ task: once.title }, other)).rejects.toMatchObject({ status: 404 });
    }
    for (const invalid of [{ task: "private-canary" }, { on: "2027-12-31" }]) {
      await expect(taskTools.plan_task({ ...once, ...invalid }, ctx)).rejects.toMatchObject({ status: 400 });
    }
    await expect(taskTools.plan_task(once, { ...ctx, role: "viewer" })).rejects.toMatchObject({ status: 403 });
    await expect(taskTools.cancel_task({ task: once.title }, { ...ctx, environmentId: "dev" }))
      .rejects.toMatchObject({ status: 403 });
  });

  it("binds cancellation by title to the exact task reviewed and protects against ambiguous names", async () => {
    const scope = await schedule();
    const input = { task: "  DAILY SUMMARY " };
    const id = await taskStamp(input, ctx);
    await taskTools.plan_task(once, ctx);
    await expect(taskTools.cancel_task(input, ctx)).rejects.toMatchObject({ status: 409 });
    await taskTools.cancel_task({ task: id }, { ...ctx, expectedStamp: id });
    await expect(taskTools.cancel_task(input, { ...ctx, expectedStamp: id })).rejects.toMatchObject({ status: 409 });
    expect(await list()).toContain(once.title);
    await taskTools.cancel_task(input, ctx);
    login();
    vi.setSystemTime(due);
    await runDueTasks(scope);
    expect(network).not.toHaveBeenCalled();
    expect(await list()).not.toContain(once.title);
  });

  it("honors a cancellation that arrives between polling and reservation", async () => {
    login();
    const scope = await schedule();
    const backend = network.getMockImplementation()!;
    network.mockImplementationOnce(async (url, init) => {
      await taskTools.cancel_task({ task: once.title }, ctx);
      return backend(url, init);
    });
    vi.setSystemTime(due);
    await runDueTasks(scope);
    expect(await list()).not.toContain(once.title);
    expect(agent.create).not.toHaveBeenCalled();
  });

  it("reserves exactly one run across concurrent workers and uses the saved driver in a fresh Agent chat", async () => {
    const token = login();
    const scope = await schedule();
    const saved = JSON.stringify(await readState(TASK_NAMESPACE, scope, () => []));
    expect(saved).not.toContain(token);
    expect(saved).not.toContain("dokploy=");
    await runDueTasks(scope);
    expect(network).not.toHaveBeenCalled();
    vi.setSystemTime(due);
    await Promise.all([runDueTasks(scope), runDueTasks(scope)]);
    await runDueTasks(scope);
    expect(agent.create.mock.calls).toEqual([[target, ctx.driverId]]);
    expect(agent.turn.mock.calls).toEqual([["new-chat", {
      kind: "ask", tools: true, requestId: expect.stringMatching(/^[\da-f-]{36}$/),
      expectedDriverId: ctx.driverId, settingsRevision: expect.stringMatching(/^[\da-f]{64}$/),
      prompt: expect.stringContaining(once.task),
    }]]);
    expect(await list()).toMatch(/no further runs.*answered.*chat new-chat/);
    expect(await list()).not.toContain(token);
  });

  it.each(["actor", "organization", "role", "project", "rule", "revoked"])("revalidates %s before a scheduled turn", async change => {
    login();
    const scope = await schedule();
    if (change === "actor") actor = "other";
    if (change === "organization") org = "other";
    if (change === "role") role = "viewer";
    if (change === "project") visible = false;
    if (change === "revoked") revoked = true;
    if (change === "rule") {
      const store = new AgentSessionStore(JSON.stringify([org, "user:" + actor]));
      const { revision } = await readAgentSettings(store, target.projectId, true);
      await writeAgentSettings(store, target.projectId, true, {
        revision, name: "Agent", access: "full", toolRules: { plan_task: "deny" },
      });
    }
    vi.setSystemTime(due);
    await runDueTasks(scope);
    expect(network).toHaveBeenCalled();
    expect(agent.create).not.toHaveBeenCalled();
    expect(agent.turn).not.toHaveBeenCalled();
    if (["role", "project", "rule"].includes(change)) expect(await list()).toContain("access denied");
  });

  it("waits for a fresh sign-in without storing or extending an expired credential", async () => {
    login();
    const scope = await schedule({ ...once, on: "2028-02-10" });
    vi.setSystemTime(due + 9 * 24 * hour);
    await runDueTasks(scope);
    login("forged");
    await runDueTasks(scope);
    expect(network).not.toHaveBeenCalled();
    login();
    await runDueTasks(scope);
    expect(agent.turn).toHaveBeenCalledOnce();
  });

  it("keeps a revoked credential out of subsequent polls until the owner signs back in", async () => {
    login();
    const scope = await schedule();
    vi.setSystemTime(due);
    revoked = true;
    await runDueTasks(scope);
    revoked = false;
    await runDueTasks(scope);
    expect(network).toHaveBeenCalledOnce();
    expect(agent.create).not.toHaveBeenCalled();
    login();
    await runDueTasks(scope);
    expect(agent.turn).toHaveBeenCalledOnce();
  });

  it("stops due tasks after failed remote sign-out even if a stale browser request finishes later", async () => {
    const scope = await schedule();
    const old = login();
    cookieStore.mockResolvedValueOnce({ get: () => ({ value: old }), set: vi.fn() });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    network.mockResolvedValueOnce(new Response(null, { status: 500 }));
    await expect(logoutAction()).rejects.toThrow("NEXT_REDIRECT");
    expect(String(network.mock.calls[0][0])).toContain("/auth/sign-out");
    login(old);
    vi.setSystemTime(due);
    await runDueTasks(scope);
    expect(network).toHaveBeenCalledOnce();
    expect(agent.create).not.toHaveBeenCalled();
    login();
    await runDueTasks(scope);
    expect(agent.turn).toHaveBeenCalledOnce();
  });

  it("evicts only the signed-out token across scopes and keeps a replacement login intact", async () => {
    const old = login();
    rememberTaskSession(actor, "second-org", request(old));
    const unrelated = freshToken();
    rememberTaskSession("other", org, request(unrelated));
    const newer = login();
    forgetTaskSession(old, now);
    expect(taskSessionCurrent(actor, "second-org", request(old))).toBe(false);
    expect(taskSessionCurrent("other", org, request(unrelated))).toBe(true);
    expect(taskSessionCurrent(actor, org, request(newer))).toBe(true);
  });

  it("does not consume a pending task when logout races the initial upstream check", async () => {
    const scope = await schedule();
    const old = login();
    const backend = network.getMockImplementation()!;
    network.mockImplementationOnce(async (url, init) => {
      forgetTaskSession(old, now);
      return backend(url, init);
    });
    vi.setSystemTime(due);
    await runDueTasks(scope);
    expect(agent.create).not.toHaveBeenCalled();
    expect(taskSessionCurrent(actor, org, request(old))).toBe(false);
    login();
    await runDueTasks(scope);
    expect(agent.turn).toHaveBeenCalledOnce();
  });

  it("coalesces a late repeat, keeps approval pending, and skips stale occurrences", async () => {
    const scope = await schedule({ ...once, every: "hour", on: undefined });
    await taskTools.plan_task(once, ctx);
    vi.setSystemTime(due + 25 * hour);
    login();
    await runDueTasks(scope);
    expect(await list()).toMatch(/missed.*\n.*missed/);
    expect(agent.turn).not.toHaveBeenCalled();
    vi.setSystemTime(due + 29 * hour);
    agent.turn.mockImplementationOnce(async (_id, input) => ({ session: { turns: [{
      requestId: input.requestId, tools: [{ status: "pending_approval" }],
    }] } }));
    await runDueTasks(scope);
    expect(agent.turn).toHaveBeenCalledOnce();
    expect(await list()).toMatch(/next 2028-02-02T16:00:00.000Z.*awaiting approval/);
  });

  it("records a failed turn without repeating a possible effect or exposing its error", async () => {
    const scope = await schedule();
    login();
    vi.setSystemTime(due);
    agent.turn.mockRejectedValueOnce(new Error("backend-private-canary"));
    await runDueTasks(scope);
    await runDueTasks(scope);
    expect(agent.turn).toHaveBeenCalledOnce();
    expect(await list()).toContain("failed");
    expect(await list()).not.toContain("canary");
  });
});
