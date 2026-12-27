import { beforeEach, describe, expect, it, vi } from "vitest";
import { runSelected } from "../ai-connections/runtime";
import { buildContextGraph } from "../context-graph/builder";
import { contextRedactor } from "../context-graph/redact";
import type { ServiceContextNode, UnifiedContextSnapshot } from "../context-graph/types";
import { prepareAction } from "./actions";
import { handoffSessionDriver, mentionsService, readContext } from "./handoff";
import { AgentSessionStore } from "./store";
import { AgentSupervisor } from "./supervisor";
import type { AgentDriverId, AgentSession } from "./types";

vi.mock("server-only", () => ({}));
vi.mock("../ai-connections/runtime", () => ({ runSelected: vi.fn() }));
vi.mock("../context-graph/builder", () => ({ buildContextGraph: vi.fn() }));
vi.mock("./actions", () => ({ serviceType: (s: ServiceContextNode) => s.kind, prepareAction: vi.fn() }));
vi.mock("./preferences", () => ({ readAgentSettings: async () => ({ access: "full", canEdit: true }) }));

const followUp = "What changed before that?";
const model = vi.mocked(runSelected);
const cursor = { snapshotId: "1", sequence: 1, viewId: "view", policyRevision: "p", graphRevision: "v1" };
const orders: ServiceContextNode = {
  trust: "data-only", name: "Orders", serviceId: "orders-internal", appName: "app", kind: "application",
  environmentId: "prod", health: "not-running", status: "error", sourceType: null,
  envShape: [], domains: [], dockerImage: null, pending: { status: "unavailable", count: null },
  deployments: [{ status: "error", createdAt: "2026-12-01T10:30:00Z", startedAt: null, finishedAt: null }],
};

function chat(activeDriver: AgentDriverId = "builtin") {
  const graph: UnifiedContextSnapshot = {
    ...cursor, cursor, scope: { projectId: "bakery" }, asOf: "2026-12-01T10:40:00Z", pendingChanges: orders.pending,
    edges: [], logs: [], services: [{ ...orders }, { ...orders, name: "Invoices", serviceId: "other" }],
  };
  const session: AgentSession = {
    id: "one", ...graph.scope, activeDriver, cursor, createdAt: graph.asOf, updatedAt: graph.asOf,
    resources: [], snapshots: [], turns: [], approvals: [], handoffs: [],
  };
  vi.mocked(buildContextGraph).mockImplementation(async (_, receive) => {
    receive?.(contextRedactor(["secret-canary"]));
    return structuredClone(graph);
  });
  const store = new AgentSessionStore("actor", "unused", "test-only");
  vi.spyOn(store, "update").mockImplementation(async (_, operation) => operation(session, vi.fn(), vi.fn()));
  const agent = new AgentSupervisor(store, () => true, true, vi.fn(), "actor", [], () => "org", "org");
  async function ask(prompt: string) {
    await agent.turn(session.id, { kind: "ask", prompt });
    return session.turns.at(-1)!;
  }
  return { ask, graph, session, agent };
}

beforeEach(() => {
  vi.clearAllMocks();
  model.mockResolvedValue("model-canary. Restart Invoices.");
});

describe("within-chat read context", () => {
  it("compares only the named service with fresh observations even if another service was flagged", async () => {
    const { ask, graph, session } = chat();
    await ask("Why did Orders stop?");
    graph.services[0].health = "running";
    graph.services.reverse();
    const next = await ask(followUp);
    expect(next.response).toContain("Orders (application) · deploy error · runtime running");
    expect(next.response).toContain("Previous check · deploy error · runtime not-running");
    expect(next.response).toContain("2026-12-01T10:30:00Z");
    expect(next.response).not.toContain("Invoices");
    expect(session.approvals).toEqual([]);
  });

  it("wire data uses the fresh numeric service index and only prior health and deploy status", async () => {
    const { ask, graph, session } = chat("ai-example");
    const first = await ask("Why did Orders stop? prior-canary secret-canary");
    expect(first.prompt).not.toContain("secret-canary");
    expect(model.mock.calls[0][4]).not.toContain("secret-canary");
    graph.services.reverse();
    expect((await ask(followUp)).source).toBe("external");
    const wire = model.mock.calls[1][4];
    const data = JSON.parse(wire.split("\n")[1]);
    expect(data.focus).toEqual({ service: 1, previous: { status: "error", health: "not-running" } });
    expect(data.services[data.focus.service].name).toBe("Orders");
    expect(data.question).toBe(followUp);
    expect(wire).not.toMatch(/internal|canary|binding|Restart Invoices/);
    expect(session.approvals).toEqual([]);
  });

  it.each(["Compare Orders and Invoices", "Check everything", "Why did Preorders stop?"])(
    "asks locally after an ambiguous or missing target in %s", async prompt => {
      const { ask } = chat("ai-example");
      await ask(prompt);
      expect((await ask(followUp)).response).toContain("Which service");
      expect(model).toHaveBeenCalledTimes(1);
    });

  it("handles literal names, word boundaries and duplicate names", async () => {
    expect(mentionsService("Check ORDERS[api].", "orders[api]")).toBe(true);
    expect(mentionsService("Check Orders-API", "Orders")).toBe(false);
    const { ask, graph } = chat("ai-example");
    graph.services[1].name = "ORDERS";
    expect((await ask("Check Orders")).response).toContain("Which service");
    expect(model).not.toHaveBeenCalled();
  });

  it("never revives context after a handoff, even on returning to the original driver", async () => {
    const { ask, session } = chat("ai-example");
    await ask("Check Orders");
    const packet = handoffSessionDriver(session, "builtin");
    expect(JSON.stringify(packet)).not.toMatch(/readFocus|binding|canary/);
    handoffSessionDriver(session, "ai-example");
    expect((await ask(followUp)).response).toContain("Which service");
    expect(model).toHaveBeenCalledTimes(1);
  });

  it("rejects a new chat, scope, moved service or same-name replacement", async () => {
    const { ask, graph, session } = chat();
    await ask("Check Orders");
    const resolve = (s: AgentSession, g: UnifiedContextSnapshot) => readContext(s, g, "ask", followUp).focus;
    expect(resolve({ ...session, id: "other" }, graph)).toBe("clarify");
    const scope = { projectId: "other-project" };
    expect(resolve({ ...session, ...scope }, { ...graph, scope })).toBe("clarify");
    graph.services[0].environmentId = "test";
    expect(resolve(session, graph)).toBe("clarify");
    graph.services[0] = { ...orders, serviceId: "new" };
    expect((await ask(followUp)).response).toContain("Which service");
  });

  it("keeps a failed model turn separate from the built-in responder", async () => {
    const { ask } = chat("ai-example");
    await ask("Check Orders");
    model.mockRejectedValueOnce(new Error("unavailable"));
    expect((await ask(followUp)).response).toContain("Which service");
  });

  it("never supplies a write target or approval, including with Full access", async () => {
    const { ask, agent, graph, session } = chat("ai-example");
    await ask("Check Orders");
    expect(readContext(session, graph, "plan", "Restart it")).toEqual({});
    await expect(agent.turn(session.id, { kind: "plan", action: "service.restart", runNow: true, prompt: "Restart it" }))
      .rejects.toMatchObject({ status: 400 });
    await ask("Restart it");
    expect(session.turns.at(-1)?.readFocus).toBeUndefined();
    expect(session.approvals).toEqual([]);
    expect(prepareAction).not.toHaveBeenCalled();
  });
});
