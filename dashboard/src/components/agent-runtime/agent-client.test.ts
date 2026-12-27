import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSession, AgentTurn, ApprovalRecord, TurnRequest } from "@/lib/agent-runtime/types";
import type { UnifiedContextSnapshot } from "@/lib/context-graph/types";
import { isSessionExpired, setSessionExpired } from "@/lib/session-expiry";
import { useAgentSession } from "./use-agent-session";
import { useAgentSettings } from "./use-agent-settings";

// Like AgentWorkbench.test, retain hook state between renders. Use real Fetch responses,
// byte streams, AbortSignals and the dashboard's shared authentication handling.
const ui = vi.hoisted(() => ({
  index: 0, state: [] as unknown[], effects: [] as (() => void | (() => void))[],
  fetch: vi.fn(), refresh: vi.fn(),
}));
vi.mock("@/lib/workspace-refresh", () => ({ refreshWorkspace: ui.refresh }));
vi.mock("react", async (original) => {
  function state(initial: unknown) {
    const index = ui.index++;
    if (!(index in ui.state)) ui.state[index] = initial;
    return [ui.state[index], (value: unknown) => {
      ui.state[index] = typeof value === "function" ? value(ui.state[index]) : value;
    }];
  }
  return {
    ...await original<typeof import("react")>(),
    useState: state,
    useRef: (value: unknown) => state({ current: value })[0],
    useEffect: (effect: () => void | (() => void)) => ui.effects.push(effect),
    useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
  };
});

const scope = { projectId: "p", environmentId: "prod" };
const now = "2026-01-01T00:00:00Z";
const cursor = { graphRevision: "version", policyRevision: "v1", sequence: 1, snapshotId: "x", viewId: "v" };
const graph: UnifiedContextSnapshot = {
  ...cursor, scope, cursor, asOf: now, edges: [], logs: [], pendingChanges: { status: "unavailable", count: null },
  services: [{
    trust: "data-only", kind: "application", health: "running", status: "done", serviceId: "svc",
    appName: "web", name: "Web", environmentId: "prod", envShape: [], domains: [], deployments: [],
    dockerImage: null, sourceType: null, pending: { status: "unavailable", count: null },
  }],
};
const session: AgentSession = {
  ...scope, id: "chat", activeDriver: "builtin", createdAt: now, updatedAt: now, cursor, snapshots: [cursor],
  turns: [], approvals: [], handoffs: [], resources: [],
};
const question: TurnRequest = { kind: "ask", prompt: "Inspect Web" };
const revision = "a".repeat(64);
const settings = { name: "Scout", access: "ask", canEdit: true, revision };
const change: TurnRequest = {
  kind: "plan", action: "service.restart", targetServiceId: "svc", runNow: true, settingsRevision: revision,
};
const record: ApprovalRecord = {
  id: "gate", runNow: true, status: "executed", actionDigest: "digest", createdAt: now, expiresAt: now,
  action: {
    kind: "service.restart", environmentId: "prod", graphRevision: "version", stateVersion: "s", risk: "medium",
    targetId: "svc", targetName: "Web", diff: "Restart", idempotencyKey: "only-once",
  },
};

let cleanup: (() => void)[] = [];
function render<T>(hook: () => T) {
  ui.index = 0;
  ui.effects = [];
  return hook();
}
const chat = () => render(() => useAgentSession(scope, { live: true }));
const prefs = (id = "p") => render(() => useAgentSettings(id));
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
function start() {
  cleanup.forEach((fn) => fn());
  cleanup = ui.effects.map((effect) => effect()).filter((fn) => typeof fn === "function");
}
function json(body: unknown, status = 200) {
  ui.fetch.mockResolvedValueOnce(Response.json(body, { status }));
}
function posted() {
  return ui.fetch.mock.calls.filter(([, init]) => init.method === "POST").map(([, init]) => JSON.parse(init.body));
}
async function mount(sessions = [session], snapshot = graph) {
  json({ drivers: [] });
  json({ sessions });
  json(snapshot);
  chat();
  start();
  await settle();
  return chat();
}
function stream() {
  let writer!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ start(controller) { writer = controller; }, cancel });
  ui.fetch.mockResolvedValueOnce(new Response(body, { headers: { "Content-Type": "application/x-ndjson; charset=utf-8" } }));
  return {
    cancel,
    close: () => writer.close(),
    send(event: object) {
      const bytes = new TextEncoder().encode(JSON.stringify({
        ...scope, sessionId: session.id, requestId: posted().at(-1).requestId, ...event,
      }) + "\r\n");
      // Split delimiters and multibyte Unicode to exercise the incremental decoder.
      for (let i = 0; i < bytes.length; i += 3) writer.enqueue(bytes.subarray(i, i + 3));
    },
  };
}
function saved(requestId: string, kind: AgentTurn["kind"] = "ask", approvals: ApprovalRecord[] = []) {
  const turn: AgentTurn = {
    id: "turn", requestId, kind, cursor, driverId: "builtin", source: "builtin", createdAt: now,
    prompt: "Inspect Web", response: "Web ✓", approvalIds: approvals.map((item) => item.id),
    artifact: { id: "a", serviceIds: ["svc"], graphRevision: "version", kind: "context.read", summary: "Online" },
  };
  return { session: { ...session, turns: [turn], approvals }, snapshot: graph };
}

beforeEach(() => {
  vi.resetAllMocks();
  ui.state = [];
  vi.stubGlobal("fetch", ui.fetch);
});
afterEach(() => {
  cleanup.forEach((fn) => fn());
  cleanup = [];
  setSessionExpired(false);
  vi.unstubAllGlobals();
});

describe("live agent turns", () => {
  it("uses the built-in analyzer, sends only read fields and displays real progress before committing the redacted result", async () => {
    const agent = await mount([]);
    expect(agent.driverId).toBe("builtin");
    json({ session, snapshot: graph });
    const wire = stream();
    const sent = agent.turn({ ...change, ...question, requestId: "ignore" });
    expect(chat()).toMatchObject({ pendingPrompt: "Inspect Web", canStop: true, partial: "" });
    expect(await agent.turn(question)).toBe(false);
    await settle();
    const [create, body] = posted();
    expect(create).toEqual({ ...scope, driverId: "builtin" });
    expect(body).toEqual({ ...question, expectedDriverId: "builtin", requestId: expect.stringMatching(/^[a-f0-9-]{36}$/) });
    expect(ui.fetch.mock.calls.at(-1)?.[1]).toMatchObject({
      cache: "no-store", mode: "same-origin", redirect: "error", headers: { Accept: "application/x-ndjson" },
    });
    wire.send({ type: "phase", phase: "context" });
    await settle();
    expect(chat().progress).toContain("context");
    wire.send({ type: "phase", phase: "driver", characters: 17, text: "unredacted canary" });
    await settle();
    expect(chat().progress).toContain("17 characters");
    expect(chat().partial).toBe("");
    expect(chat().session?.turns).toEqual([]);
    wire.send({ type: "phase", phase: "saving" });
    await settle();
    expect(chat().progress).toContain("Saving");
    wire.send({ type: "result", ...saved(body.requestId) });
    wire.close();
    expect(await sent).toBe(true);
    expect(chat()).toMatchObject({ pendingPrompt: "", busy: "", canStop: false, progress: "", error: "" });
    expect(chat().session?.turns[0].response).toBe("Web ✓");
    expect(ui.refresh).not.toHaveBeenCalled();
  });

  it("stops the reader and retries an interrupted diagnosis under the same request ID only on explicit resubmission", async () => {
    const agent = await mount();
    const first = stream();
    const sent = agent.turn({ kind: "diagnose" });
    await settle();
    const staleStop = chat().stop;
    staleStop();
    expect(await sent).toBe(false);
    expect(first.cancel).toHaveBeenCalledOnce();
    expect(chat()).toMatchObject({ pendingPrompt: "", canStop: false, busy: "", error: "" });
    const next = stream();
    const retried = chat().turn({ kind: "diagnose" });
    staleStop();
    next.close();
    expect(await retried).toBe(false);
    expect(chat().error).toContain("interrupted");
    expect(posted()).toHaveLength(2);
    const final = stream();
    const success = chat().turn({ kind: "diagnose" });
    final.send({ type: "result", replayed: true, ...saved(posted()[0].requestId, "diagnose") });
    final.close();
    expect(await success).toBe(true);
    expect(new Set(posted().map((item) => item.requestId)).size).toBe(1);
    const again = stream();
    const fresh = chat().turn({ kind: "diagnose" });
    again.close();
    expect(await fresh).toBe(false);
    expect(posted()[3].requestId).not.toBe(posted()[0].requestId);
  });

  it("keeps the first draft usable if session creation loses the network", async () => {
    const agent = await mount([]);
    ui.fetch.mockRejectedValueOnce(new TypeError("network canary"));
    expect(await agent.turn(question)).toBe(false);
    expect(chat().data).not.toBeNull();
    expect(chat().error).toContain("interrupted");
    expect(posted()).toEqual([{ ...scope, driverId: "builtin" }]);
  });

  it("does not send a first question into a nonempty chat", async () => {
    const agent = await mount([]);
    json(saved("existing"));
    expect(await agent.turn(question)).toBe(false);
    expect(chat().data).toBeNull();
    expect(posted()).toHaveLength(1);
  });

  it("blocks late callbacks after a different scope replaces the current chat", async () => {
    const agent = await mount();
    const wire = stream();
    const sent = agent.turn(question);
    await settle();
    const invalid = render(() => useAgentSession({ projectId: "../invalid" }, { live: true }));
    start();
    expect(invalid).toMatchObject({ busy: "", data: null, canStop: false, pendingPrompt: "" });
    expect(await sent).toBe(false);
    expect(wire.cancel).toHaveBeenCalledOnce();
    expect(await agent.turn(change)).toBe(false);
    expect(posted()).toHaveLength(1);
  });

  it("rejects duplicate results instead of committing a partial transcript", async () => {
    const agent = await mount();
    const wire = stream();
    const sent = agent.turn(question);
    const event = { type: "result", ...saved(posted()[0].requestId) };
    wire.send(event);
    wire.send(event);
    wire.close();
    expect(await sent).toBe(false);
    expect(chat().data).toBeNull();
  });

  it.each([
    { projectId: "other" }, { environmentId: "other" }, { sessionId: "other" }, { requestId: "other" },
    { phase: "unknown" }, { characters: -1 }, { type: "delta", text: "canary" },
    { type: "result", ...saved("different") },
  ])("clears data after a mismatched event %j", async (fields) => {
    const agent = await mount();
    const wire = stream();
    const sent = agent.turn(question);
    wire.send({ type: "phase", phase: "driver", ...fields });
    wire.close();
    expect(await sent).toBe(false);
    expect(chat()).toMatchObject({ data: null, session: null, progress: "", canStop: false });
    expect(chat().error).not.toContain("canary");
  });

  it.each([401, 403, 409])("hides cached data on streamed HTTP %i errors", async (status) => {
    const agent = await mount();
    const wire = stream();
    const sent = agent.turn(question);
    wire.send({ type: "error", status, error: "Access denied." });
    expect(await sent).toBe(false);
    expect(isSessionExpired()).toBe(status === 401);
    expect(chat().data).toBeNull();
    expect(posted()).toHaveLength(1);
  });
});

describe("explicit changes", () => {
  it("binds direct dispatch to one typed request and refreshes both workspace and scoped graph", async () => {
    const agent = await mount();
    ui.fetch.mockImplementationOnce(async (_url, init) => {
      const { requestId } = JSON.parse(init.body);
      return Response.json(saved(requestId, "plan", [record]));
    });
    json({ ...graph, graphRevision: "after" });
    const sent = agent.turn({ ...change, templateId: "unused", envKey: "unused" });
    expect(chat().canStop).toBe(false);
    expect(await agent.turn(change)).toBe(false);
    expect(await sent).toBe(true);
    expect(posted()).toEqual([{ ...change, expectedDriverId: "builtin", requestId: expect.any(String) }]);
    expect(ui.fetch.mock.calls[3][1].headers.Accept).toBe("application/json");
    expect(ui.refresh).toHaveBeenCalledOnce();
    expect(ui.fetch.mock.calls[4][0]).toBe("/api/projects/p/context-graph?environmentId=prod");
    expect(chat().data?.graph.graphRevision).toBe("after");
    expect(chat().session?.approvals[0].status).toBe("executed");
  });

  it("keeps a review pending without a refresh or automatic dispatch", async () => {
    const agent = await mount();
    ui.fetch.mockImplementationOnce(async (_url, init) => Response.json(saved(JSON.parse(init.body).requestId, "plan",
      [{ ...record, runNow: undefined, status: "pending_approval" }])));
    expect(await agent.turn({ kind: "plan", action: "service.restart", targetServiceId: "svc" })).toBe(true);
    expect(posted()[0]).not.toHaveProperty("runNow");
    expect(ui.refresh).not.toHaveBeenCalled();
    expect(chat().session?.approvals[0].status).toBe("pending_approval");
  });

  it.each([
    { action: undefined }, { targetServiceId: undefined }, { targetServiceId: "foreign" },
    { settingsRevision: undefined }, { settingsRevision: "invalid" },
  ])("requires a concrete action, target and settings revision before creating a session %j", async (overrides) => {
    const agent = await mount([]);
    expect(await agent.turn({ ...change, ...overrides })).toBe(false);
    expect(posted()).toEqual([]);
  });

  it("does not retry an ambiguous direct change or accept a mismatched target", async () => {
    const agent = await mount();
    ui.fetch.mockImplementationOnce(async (_url, init) => Response.json(saved(JSON.parse(init.body).requestId, "plan",
      [{ ...record, action: { ...record.action, targetId: "other" } }])));
    expect(await agent.turn(change)).toBe(false);
    expect(chat().data).toBeNull();
    expect(await chat().turn(change)).toBe(false);
    expect(await agent.turn(change)).toBe(false);
    expect(posted()).toHaveLength(1);
    expect(ui.refresh).not.toHaveBeenCalled();
  });

  it("does not retry an unconfirmed effect after a network error, even from a stale control", async () => {
    const agent = await mount();
    ui.fetch.mockRejectedValueOnce(new TypeError("network canary"));
    expect(await agent.turn(change)).toBe(false);
    expect(chat().error).toContain("Reload to check the outcome");
    expect(chat().data).toBeNull();
    expect(await agent.turn(change)).toBe(false);
    expect(posted()).toHaveLength(1);
  });

  it("keeps the recorded outcome distinct from failed observation and never resubmits", async () => {
    const agent = await mount();
    ui.fetch.mockImplementationOnce(async (_url, init) => Response.json(saved(JSON.parse(init.body).requestId, "plan", [record])));
    json({ error: "canary" }, 502);
    expect(await agent.turn(change)).toBe(true);
    expect(chat().error).toContain("Change recorded");
    expect(chat().data).toBeNull();
    expect(posted()).toHaveLength(1);
  });
});

describe("chat deletion", () => {
  const other = { ...session, id: "other" };
  const deleted = () => ui.fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
  const missing = () => json({ error: "Session not found." }, 404);
  const methods = () => ui.fetch.mock.calls.slice(3).map(([url, init]) => [url, init.method ?? "GET"]);

  it("checks the exact chat, clears active selection, and blocks stale callbacks and duplicate clicks", async () => {
    const agent = await mount([session, other]);
    deleted();
    missing();
    const pending = agent.remove(session.id);
    expect(chat()).toMatchObject({ busy: "Deleting chat…", canStop: false });
    expect(await agent.remove(session.id)).toBe(false);
    expect(await pending).toBe(true);
    expect(chat()).toMatchObject({ session: null, busy: "", error: "", data: { sessions: [other] } });
    expect(await agent.remove(session.id)).toBe(false);
    expect(await agent.turn(question)).toBe(false);
    expect(methods()).toEqual([["/api/agent-sessions/chat", "DELETE"], ["/api/agent-sessions/chat", "GET"]]);
    expect(ui.fetch.mock.calls[3][1]).not.toHaveProperty("body");
    expect(ui.fetch.mock.calls[3][1]).toMatchObject({ cache: "no-store", mode: "same-origin", redirect: "error" });
    // Re-run just the list effect with a stale response, without changing the scope.
    chat().refresh();
    chat();
    json({ drivers: [] });
    json({ sessions: [session, other] });
    json(graph);
    cleanup[0]();
    cleanup[0] = ui.effects[0]() as () => void;
    await settle();
    expect(chat().data?.sessions).toEqual([other]);
    expect(chat().session).toBeNull();
  });

  it.each(["network", "already missing", "gateway"])("reconciles %s without resending a delete or switching other chats", async (failure) => {
    const agent = await mount([session, other]);
    if (failure === "network") ui.fetch.mockRejectedValueOnce(new TypeError("lost reply"));
    else if (failure === "already missing") missing();
    else json({ error: "gateway" }, 502);
    missing();
    expect(await agent.remove(other.id)).toBe(true);
    expect(chat().session?.id).toBe(session.id);
    expect(chat().data?.sessions).toEqual([session]);
    expect(methods()).toEqual([["/api/agent-sessions/other", "DELETE"], ["/api/agent-sessions/other", "GET"]]);
  });

  it.each([401, 403])("conceals history immediately after HTTP %i", async (status) => {
    const agent = await mount();
    json({ error: "Access denied." }, status);
    expect(await agent.remove(session.id)).toBe(false);
    expect(chat().data).toBeNull();
    expect(methods()).toHaveLength(1);
    expect(isSessionExpired()).toBe(status === 401);
  });

  it("allows an explicit retry of a locked chat only after reloading the scoped list", async () => {
    const agent = await mount();
    json({ error: "Session is locked. Refresh before trying again." }, 409);
    expect(await agent.remove(session.id)).toBe(false);
    expect(chat().data).toBeNull();
    expect(await agent.remove(session.id)).toBe(false);
    expect(methods()).toHaveLength(1);
    chat().refresh();
    const reloaded = await mount();
    deleted();
    missing();
    expect(await reloaded.remove(session.id)).toBe(true);
    expect(chat().data?.sessions).toEqual([]);
  });

  it.each([200, 403, 404, 503])("does not claim deletion when readback is unverified (%i)", async (status) => {
    const agent = await mount();
    deleted();
    json(status === 200 ? { session } : { error: "Other response." }, status);
    expect(await agent.remove(session.id)).toBe(false);
    expect(chat().data).toBeNull();
    expect(await agent.remove(session.id)).toBe(false);
    expect(methods()).toHaveLength(2);
  });

  it("rejects a foreign ID, an invalid path or an active stream", async () => {
    const agent = await mount();
    expect(await agent.remove("not-listed")).toBe(false);
    expect(await agent.remove("../chat")).toBe(false);
    const wire = stream();
    const pending = agent.turn(question);
    expect(await agent.remove(session.id)).toBe(false);
    wire.close();
    await pending;
    expect(methods()).toEqual([["/api/agent-sessions/chat/turns", "POST"]]);
  });
});

describe("agent settings", () => {
  async function load(value: unknown = settings) {
    json(value);
    prefs();
    start();
    await settle();
    return prefs();
  }

  it("sends a normalized name and verified revision once and blocks stale callbacks", async () => {
    const current = await load();
    expect(ui.fetch.mock.calls[0][0]).toBe("/api/agent-settings?projectId=p");
    const updated = { ...settings, name: "Echo", access: "full", revision: "b".repeat(64) };
    json(updated);
    const saved = current.save("  Echo ", "full");
    expect(prefs().loading).toBe(true);
    expect(await current.save("Again", "ask")).toBe(false);
    expect(await saved).toBe(true);
    expect(prefs()).toMatchObject({ loading: false, settings: updated, error: "" });
    expect(await current.save("Again", "ask")).toBe(false);
    expect(posted()).toEqual([{ projectId: "p", name: "Echo", access: "full", revision }]);
  });

  it("discards a late response after switching projects and hides data while reloading", async () => {
    let finish!: (response: Response) => void;
    ui.fetch.mockReturnValueOnce(new Promise<Response>((resolve) => { finish = resolve; }));
    prefs();
    start();
    json({ ...settings, name: "Other" });
    expect(prefs("other").settings).toBeNull();
    start();
    expect(ui.fetch.mock.calls[0][1].signal.aborted).toBe(true);
    finish(Response.json(settings));
    await settle();
    expect(prefs("other").settings?.name).toBe("Other");
    prefs("other").reload();
    expect(prefs("other")).toMatchObject({ loading: true, settings: null });
  });

  it.each([401, 403, 409, 503])("drops permissions after a failed save (HTTP %i) and requires a new read", async (status) => {
    const current = await load();
    json({ error: "canary" }, status);
    expect(await current.save("Scout", "full")).toBe(false);
    expect(prefs().settings).toBeNull();
    expect(prefs().error).not.toContain("canary");
    expect(await current.save("Scout", "full")).toBe(false);
    expect(posted()).toHaveLength(1);
  });

  it("allows a read-only rename but rejects elevated access or invisible names", async () => {
    const viewer = { ...settings, canEdit: false, access: "read" };
    const current = await load(viewer);
    expect(await current.save("Echo", "ask")).toBe(false);
    expect(await current.save("E\u200bcho", "read")).toBe(false);
    json({ ...viewer, name: "Echo" });
    expect(await current.save("Echo", "read")).toBe(true);
    expect(posted()).toHaveLength(1);
  });

  it.each([{ canEdit: false }, { name: "" }, { revision: "123" }, { access: "admin" }])("rejects invalid settings %j", async (overrides) => {
    const result = await load({ ...settings, ...overrides });
    expect(result.settings).toBeNull();
    expect(result.error).toContain("Could not load");
  });
});
