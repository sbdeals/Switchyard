import { useEffect, useRef, useState } from "react";
import { ApiError, apiFetch } from "@/lib/api-client";
import { builtinDriver, isAgentDriver } from "@/lib/agent-runtime/types";
import type { AgentDriverId, AgentScope, AgentSession, ApprovalDecision, ApprovalRecord, TurnRequest } from "@/lib/agent-runtime/types";
import type { UnifiedContextSnapshot } from "@/lib/context-graph/types";
import { refreshWorkspace } from "@/lib/workspace-refresh";
import type { DriverOption } from "./DriverPicker";
import { hasMaskedVariables } from "./ContextGraphSummary";

interface WorkbenchData {
  drivers: DriverOption[];
  defaultId?: AgentDriverId;
  graph: UnifiedContextSnapshot;
  sessions: AgentSession[];
}

type SessionResult = { session: AgentSession; snapshot?: UnifiedContextSnapshot };

function errorMessage(cause: unknown, fallback: string) {
  // A proxy or upstream outage can return arbitrary diagnostic text.
  return cause instanceof ApiError && [400, 401, 403, 404, 409].includes(cause.status) ? cause.message : fallback;
}

async function request<T>(url: string, signal: AbortSignal, body?: object): Promise<T> {
  const result = await apiFetch(url, {
    signal, cache: "no-store", mode: "same-origin", redirect: "error",
    ...(body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const data: T = await result.json();
  signal.throwIfAborted();
  return data;
}

function checkScope(actual: AgentScope, scope: AgentScope) {
  if (actual.projectId !== scope.projectId || actual.environmentId !== scope.environmentId) throw new Error("Unexpected scope.");
}

// These server-provided IDs will become URL path segments on the next POST.
const identifier = (value: unknown) => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
function checkSession(session: AgentSession, scope: AgentScope, expectedId?: string, expectedDriver?: AgentDriverId) {
  checkScope(session, scope);
  if (!identifier(session.id) || (expectedId !== undefined && session.id !== expectedId)
    || !isAgentDriver(session.activeDriver) || (expectedDriver && session.activeDriver !== expectedDriver)
    || !session.approvals.every((item) => identifier(item.id)
      && (!scope.environmentId || item.action.environmentId === scope.environmentId))) throw new Error("Unexpected session.");
}

function checked(graph: UnifiedContextSnapshot, scope: AgentScope) {
  checkScope(graph.scope, scope);
  if (!hasMaskedVariables(graph) || (scope.environmentId
    && graph.services.some((service) => service.environmentId !== scope.environmentId))) throw new Error("Unexpected graph.");
  return graph;
}

/** A fresh instance is mounted for each project/environment. No prompts go to browser storage. */
export function useAgentSession({ projectId, environmentId }: AgentScope) {
  const [data, setData] = useState<WorkbenchData | null>(null);
  const [sessionId, setSessionId] = useState<string>();
  const [choice, setChoice] = useState<AgentDriverId>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("Loading workbench…");
  const [generation, setGeneration] = useState(0);
  const active = useRef<AbortController | null>(null);
  const session = data?.sessions.find((item) => item.id === sessionId) ?? null;
  const driverId = choice ?? session?.activeDriver ?? data?.defaultId ?? "codex-cli";
  const graphUrl = `/api/projects/${encodeURIComponent(projectId)}/context-graph`
    + (environmentId ? `?environmentId=${encodeURIComponent(environmentId)}` : "");

  function refresh() {
    if (active.current) return;
    // A handoff in another tab must not silently redirect an existing draft.
    if (data) setChoice(driverId);
    setError("");
    setBusy("Refreshing context…");
    setGeneration((value) => value + 1);
  }

  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    const query = new URLSearchParams({ projectId });
    if (environmentId) query.set("environmentId", environmentId);
    Promise.all([
      request<{ drivers: DriverOption[] }>("/api/agent-drivers", signal),
      request<{ sessions: AgentSession[]; preference?: AgentDriverId | DriverOption }>(`/api/agent-sessions?${query}`, signal),
      request<UnifiedContextSnapshot>(graphUrl, signal),
    ]).then(([{ drivers }, { sessions, preference }, graph]) => {
      if (signal.aborted) return;
      for (const session of sessions) checkSession(session, { projectId, environmentId });
      const defaultId = typeof preference === "string" ? preference : preference?.id;
      const choices = typeof preference === "object" && preference.id !== "builtin"
        ? [preference, builtinDriver, ...drivers] : [builtinDriver, ...drivers];
      setData({ drivers: choices, defaultId, sessions, graph: checked(graph, { projectId, environmentId }) });
      setSessionId((current) => current === undefined ? sessions[0]?.id ?? ""
        : sessions.some((item) => item.id === current) ? current : "");
    }).catch((cause) => {
      if (signal.aborted) return;
      setData(null);
      setError(errorMessage(cause, "Could not load the workbench."));
    }).finally(() => {
      if (!signal.aborted) {
        active.current = null;
        setBusy("");
      }
    });
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [projectId, environmentId, graphUrl, generation]);

  function accept({ session, snapshot }: SessionResult, expectedId?: string, expectedDriver?: AgentDriverId) {
    checkSession(session, { projectId, environmentId }, expectedId, expectedDriver);
    const graph = snapshot && checked(snapshot, { projectId, environmentId });
    setData((old) => old && {
      ...old,
      graph: graph ?? old.graph,
      sessions: [session, ...old.sessions.filter((item) => item.id !== session.id)],
    });
    setSessionId(session.id);
    setChoice(driverId);
    return session;
  }

  // Lock synchronously so two clicks before the next render can't start concurrent requests.
  async function run(label: string, fn: (signal: AbortSignal) => Promise<void>): Promise<boolean> {
    if (active.current || busy || !data) return false;
    const controller = new AbortController();
    active.current = controller;
    setBusy(label);
    setError("");
    try {
      await fn(controller.signal);
      return true;
    } catch (cause) {
      if (!controller.signal.aborted) {
        if (!(cause instanceof ApiError) || cause.status !== 400) setData(null);
        setError(errorMessage(cause, "Request interrupted. Reload to check the outcome."));
      }
      return false;
    } finally {
      if (!controller.signal.aborted) {
        active.current = null;
        setBusy("");
      }
    }
  }

  function turn(input: TurnRequest) {
    return run("Analyzing project…", async (signal) => {
      const current = session ?? accept(await request<SessionResult>("/api/agent-sessions", signal, {
        projectId, environmentId, driverId,
      }), undefined, driverId);
      accept(await request<SessionResult>(`/api/agent-sessions/${current.id}/turns`, signal, {
        ...input, expectedDriverId: driverId,
      }), current.id, driverId);
    });
  }

  function handoff() {
    if (!session) return;
    void run("Switching drivers…", async (signal) => {
      accept(await request<SessionResult>(`/api/agent-sessions/${session.id}/handoff`, signal, {
        driverId, expectedDriverId: session.activeDriver,
      }), session.id, driverId);
    });
  }

  function decide(approval: ApprovalRecord, decision: ApprovalDecision) {
    if (!session) return;
    void run(decision === "approve" ? "Executing approved change…" : "Rejecting change…", async (signal) => {
      const result = await request<SessionResult>(`/api/agent-sessions/${session.id}/approvals/${approval.id}`, signal, {
        actionDigest: approval.actionDigest, decision,
      });
      const decided = result.session.approvals.find((item) => item.id === approval.id);
      if (!decided || decided.actionDigest !== approval.actionDigest || (decision === "reject"
        ? decided.status !== "rejected" : !["approved", "executed", "failed"].includes(decided.status))) {
        throw new Error("Unconfirmed approval decision.");
      }
      accept(result, session.id);
      if (decision === "approve") {
        void refreshWorkspace();
        const graph = checked(await request<UnifiedContextSnapshot>(graphUrl, signal), { projectId, environmentId });
        setData((old) => old && { ...old, graph });
      }
    });
  }

  function select(id: string) {
    setSessionId(id);
    setChoice(undefined);
    setError("");
  }

  return { data, session, driverId, busy, error, refresh, select, setChoice, turn, handoff, decide };
}
