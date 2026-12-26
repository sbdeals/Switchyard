import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as graph } from "@/app/api/projects/[projectId]/context-graph/route";
import { GET as drivers } from "@/app/api/agent-drivers/route";
import { POST as create, GET as list } from "@/app/api/agent-sessions/route";
import { GET as detail, DELETE as remove } from "@/app/api/agent-sessions/[id]/route";
import { POST as turn } from "@/app/api/agent-sessions/[id]/turns/route";
import { POST as handoff } from "@/app/api/agent-sessions/[id]/handoff/route";
import { POST as decide } from "@/app/api/agent-sessions/[id]/approvals/[approvalId]/route";
import { sealSession } from "../session";
import { AgentSessionStore } from "./store";
import type { AgentSession, ApprovalRecord } from "./types";

const state = vi.hoisted(() => ({ token: "", logs: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: state.token }) }) }));
vi.mock("../docker", () => ({ listRuntimeStates: async () => { throw new Error("no docker"); }, readDeploymentRuntimeLogs: state.logs }));

const scope = { projectId: "p", environmentId: "e" };
const initial = { ...scope, driverId: "codex-cli" };
const origin = "http://dashboard.test";
const params = (id: string, approvalId = "") => ({ params: Promise.resolve({ id, approvalId }) });
const project = (projectId = "p") => ({ params: Promise.resolve({ projectId }) });
const network = vi.fn<typeof fetch>();
const writes: string[] = [];
let root: string;
let actor: string;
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

function approve(id: string, entry: ApprovalRecord) {
  return decide(req("POST", { decision: "approve", actionDigest: entry.actionDigest }), params(id, entry.id));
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
  actor = "owner";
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
      if (path === "compose.deployTemplate") return Response.json({ composeId: "generated" });
      return Response.json({});
    }
    if (path === "project.all") return Response.json(visible ? [{
      projectId: "p", name: "Project", env: "SHARED=shared-canary",
      environments: [{ environmentId: "e", name: "Main", compose: permitted ? [{ composeId: "stack" }] : [] },
        { environmentId: "other", name: "Other" }],
    }] : []);
    if (path === "user.get") return Response.json({ userId: actor });
    if (path.startsWith("environment.one?")) return Response.json({ env: "REGION=region-canary" });
    if (path === "compose.one?composeId=stack") return Response.json({
      composeId: "stack", environmentId: "e", name: "Backend", appName: "backend", composeStatus: "error",
      env: "TOKEN=" + secret, deployments: [{ status: "error", title: "deployment-canary" }],
    });
    if (path === "compose.templates") return Response.json([{ id: "redis", version: "v1", name: "Cache" }]);
    if (path === "compose.one?composeId=generated") return Response.json({});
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
  it("requires real sealed credentials on all endpoints and revalidates upstream", async () => {
    for (const token of ["", "forged", sealSession({ dokployCookie: "expired", email: "", iat: 1 })]) {
      state.token = token;
      for (const invoke of [drivers, list, (r: Request) => graph(r, project()), (r: Request) => detail(r, params("id"))]) {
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
    await read(await create(req("POST", { ...initial, driverId: "a".repeat(26000) })), 413);
    expect(state.logs).not.toHaveBeenCalled();
    const snapshot = await read(await graph(req("GET", undefined, "?environmentId=e&includeLogs=true"), project()));
    expect(snapshot.logs[0].trust).toBe("data-only");
    expect(snapshot.services.map((s: { serviceId: string }) => s.serviceId)).toEqual(["stack"]);
    expect(snapshot.services[0].envShape).toHaveLength(3);
    expect((await read(await drivers(req()))).drivers).toHaveLength(5);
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

describe("supervisor through the authenticated API", () => {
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

  it("durably claims before dispatch and consumes one concurrent approval only once", async () => {
    const { id } = await start();
    const entry = await plan(id);
    expect(writes).toEqual([]);
    let claimed: string | undefined;
    onWrite = async () => {
      claimed = (await new AgentSessionStore("user:owner").get(id)).approvals[0].status;
    };
    const responses = await Promise.all([approve(id, entry), approve(id, entry), approve(id, entry)]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect(claimed).toBe("approved");
    expect(writes).toEqual(["compose.deploy"]);
    expect((await read(await detail(req(), params(id)))).session.approvals[0].status).toBe("executed");
    await read(await approve(id, entry), 409);
  });

  it("rejects forged IDs, digest drift, changed configuration, revoked access and expired approvals", async () => {
    const { id } = await start();
    const entry = await plan(id);
    await read(await approve(id, { ...entry, id: "wrong" }), 409);
    await read(await approve(id, { ...entry, actionDigest: "sha256:" + "0".repeat(64) }), 409);
    await read(await decide(req("POST", { decision: "approve" }), params(id, entry.id)), 409);
    visible = false;
    await read(await approve(id, entry), 403);
    visible = true;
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
