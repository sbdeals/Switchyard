import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ApiError } from "@/lib/api-client";
import { SESSION_EXPIRED_MESSAGE } from "@/lib/action-call";
import { builtinDriver, isAgentDriver } from "@/lib/agent-runtime/types";
import type { AgentDriverId, AgentScope, AgentSession, ApprovalDecision, ApprovalRecord, TurnRequest } from "@/lib/agent-runtime/types";
import type { UnifiedContextSnapshot } from "@/lib/context-graph/types";
import { isSessionExpired, subscribeSessionExpiry } from "@/lib/session-expiry";
import { refreshWorkspace } from "@/lib/workspace-refresh";
import type { DriverOption } from "./DriverPicker";
import { checked, checkSession, confirmedTurn, identifier, turnBody } from "./agent-session-data";
import { deleteSession, request, streamTurn, TransportInterrupted } from "./agent-transport";

interface WorkbenchData {
  drivers: DriverOption[];
  defaultId?: AgentDriverId;
  graph: UnifiedContextSnapshot;
  sessions: AgentSession[];
}

type SessionResult = { session: AgentSession; snapshot?: UnifiedContextSnapshot; replayed?: true };
type Pending = { controller: AbortController; prompt: string; progress: string };

function errorMessage(cause: unknown, fallback: string) {
  // A proxy or upstream outage can return arbitrary diagnostic text.
  return cause instanceof ApiError && [400, 401, 403, 404, 409].includes(cause.status) ? cause.message : fallback;
}

function requestId() {
  // crypto.randomUUID is unavailable on some self-hosted HTTP dashboards.
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return [...bytes].map((byte, i) => ([4, 6, 8, 10].includes(i) ? "-" : "") + byte.toString(16).padStart(2, "0")).join("");
}

/** A fresh instance is mounted for each project/environment. No prompts go to browser storage. */
export function useAgentSession({ projectId, environmentId }: AgentScope, { live = false }: { live?: boolean } = {}) {
  const expired = useSyncExternalStore(subscribeSessionExpiry, isSessionExpired, () => false);
  const valid = identifier(projectId) && (environmentId === undefined || identifier(environmentId));
  const scope = JSON.stringify([projectId, environmentId, live, expired]);
  const [owner, setOwner] = useState(scope);
  const [data, setData] = useState<WorkbenchData | null>(null);
  const [sessionId, setSessionId] = useState<string>();
  const [choice, setChoice] = useState<AgentDriverId>();
  const [error, setError] = useState("");
  const initial = live ? "Loading agent…" : "Loading workbench…";
  const [busy, setBusy] = useState(initial);
  const [generation, setGeneration] = useState(0);
  const [pending, setPending] = useState<Pending | null>(null);
  const active = useRef<AbortController | null>(null);
  const verified = useRef<string | null>(null);
  const retry = useRef<{ key: string; id: string; sessionId: string } | null>(null);
  const removed = useRef(new Set<string>());
  const session = data?.sessions.find((item) => item.id === sessionId) ?? null;
  const driverId = choice ?? session?.activeDriver ?? data?.defaultId ?? (live ? "builtin" : "codex-cli");
  const graphUrl = `/api/projects/${encodeURIComponent(projectId)}/context-graph`
    + (environmentId ? `?environmentId=${encodeURIComponent(environmentId)}` : "");

  if (owner !== scope) {
    setOwner(scope);
    setData(null);
    setSessionId(undefined);
    setChoice(undefined);
    setError("");
    setBusy(initial);
    setPending(null);
  }

  function refresh() {
    if (active.current || expired || !valid) return;
    verified.current = null;
    // A handoff in another tab must not silently redirect an existing draft.
    if (data) setChoice(driverId);
    setError("");
    setBusy("Refreshing context…");
    setGeneration((value) => value + 1);
  }

  useEffect(() => {
    if (expired || !valid) return;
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
      if (!Array.isArray(sessions) || new Set(sessions.map((item) => item.id)).size !== sessions.length) {
        throw new Error("Invalid session list.");
      }
      for (const session of sessions) checkSession(session, { projectId, environmentId });
      const defaultId = typeof preference === "string" ? preference : preference?.id;
      const choices = typeof preference === "object" && preference.id !== "builtin"
        ? [preference, builtinDriver, ...drivers] : [builtinDriver, ...drivers];
      if ((defaultId !== undefined && !isAgentDriver(defaultId))
        || !choices.every((item) => isAgentDriver(item.id) && typeof item.name === "string"
          && (item.authMode === undefined || ["subscription", "local", "custom"].includes(item.authMode))
          && (item.authDescription === undefined || typeof item.authDescription === "string")
          && (item.detail === undefined || typeof item.detail === "string"))) {
        throw new Error("Invalid driver list.");
      }
      const retained = sessions.filter((item) => !removed.current.has(item.id));
      setData({ drivers: choices, defaultId, sessions: retained, graph: checked(graph, { projectId, environmentId }) });
      setSessionId((current) => current === undefined ? retained[0]?.id ?? ""
        : retained.some((item) => item.id === current) ? current : "");
      verified.current = scope;
    }).catch((cause) => {
      if (signal.aborted) return;
      setData(null);
      setError(errorMessage(cause, live ? "Could not load the agent." : "Could not load the workbench."));
    }).finally(() => {
      if (!signal.aborted) {
        active.current = null;
        setBusy("");
      }
    });
    return () => {
      active.current?.abort();
      active.current = null;
      verified.current = null;
    };
  }, [projectId, environmentId, graphUrl, generation, live, expired, scope, valid]);

  useEffect(() => () => {
    retry.current = null;
    removed.current = new Set();
  }, [scope]);

  function accept({ session, snapshot }: SessionResult, expected: AgentSession | undefined, expectedDriver: AgentDriverId) {
    if (verified.current !== scope || isSessionExpired() || removed.current.has(session.id)
      || (expected && session.organizationId !== expected.organizationId)
      || (!expected && live && (!snapshot || session.turns.length || session.approvals.length || session.handoffs.length))) {
      throw new Error("Unexpected session context.");
    }
    checkSession(session, { projectId, environmentId }, expected?.id, expectedDriver);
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
  async function run(label: string, fn: (signal: AbortSignal) => Promise<void>, prompt?: string): Promise<boolean> {
    if (active.current || busy || !data || verified.current !== scope || isSessionExpired()
      || (session && removed.current.has(session.id))) return false;
    const controller = new AbortController();
    active.current = controller;
    setBusy(label);
    setError("");
    if (prompt !== undefined) setPending({ controller, prompt, progress: label });
    try {
      await fn(controller.signal);
      return !controller.signal.aborted;
    } catch (cause) {
      if (!controller.signal.aborted) {
        const interrupted = prompt !== undefined && (cause instanceof TransportInterrupted
          || (cause instanceof ApiError && cause.status >= 500));
        if (!interrupted && (!(cause instanceof ApiError) || cause.status !== 400)) {
          verified.current = null;
          setData(null);
        }
        if (cause instanceof ApiError && [400, 401, 403, 404].includes(cause.status)) retry.current = null;
        setError(interrupted ? "Reply interrupted. Send the same question to retry."
          : errorMessage(cause, "Request interrupted. Reload to check the outcome."));
      }
      return false;
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy("");
        setPending(null);
      }
    }
  }

  function stop() {
    // A stale Stop control cannot abort a subsequent change or approval.
    if (!pending || active.current !== pending.controller) return;
    pending.controller.abort();
    active.current = null;
    setPending(null);
    setBusy("");
  }

  async function afterExecution(signal: AbortSignal) {
    try {
      const [snapshot, refreshed] = await Promise.all([
        request<UnifiedContextSnapshot>(graphUrl, signal), refreshWorkspace(),
      ]);
      signal.throwIfAborted();
      const graph = checked(snapshot, { projectId, environmentId });
      setData((old) => old && { ...old, graph });
      if (refreshed === false) setError("Change recorded. The workspace could not refresh.");
    } catch (cause) {
      // The decision was recorded. A failed readback must never re-enable its submit button.
      if (signal.aborted) return;
      verified.current = null;
      setData(null);
      setError(errorMessage(cause, "Change recorded. Reload to check the service before requesting another change."));
    }
  }

  function turn(input: TurnRequest) {
    if (!data || (session && session.activeDriver !== driverId)) return Promise.resolve(false);
    const read = live && (input.kind === "ask" || input.kind === "diagnose");
    const label = read ? (session ? "Reading project context…" : "Starting chat…")
      : !live ? "Analyzing project…" : input.runNow ? "Running change…" : "Preparing change…";
    return run(label, async (signal) => {
      const body = turnBody(input, driverId, data.graph, live);
      const current = session ?? accept(await request<SessionResult>("/api/agent-sessions", signal, {
        projectId, environmentId, driverId,
      }), undefined, driverId);
      signal.throwIfAborted();
      if (live) {
        const key = JSON.stringify([scope, current.id, body]);
        if (retry.current?.key !== key) retry.current = { key, id: requestId(), sessionId: current.id };
        body.requestId = retry.current.id;
      }
      const result = body.requestId && (body.kind === "ask" || body.kind === "diagnose")
        ? await streamTurn({ projectId, environmentId }, current.id,
          { ...body, kind: body.kind, requestId: body.requestId }, signal, ({ phase, characters }) => {
            const progress = phase === "context" ? "Reading project context…"
              : phase === "saving" ? "Saving reply…"
              : characters !== undefined ? `Receiving reply · ${characters.toLocaleString()} characters`
              : driverId === "builtin" ? "Analyzing project…" : "Waiting for the model…";
            setPending((old) => old?.controller.signal === signal ? { ...old, progress } : old);
          })
        : await request<SessionResult>(`/api/agent-sessions/${current.id}/turns`, signal, body);
      signal.throwIfAborted();
      if (live && !result.snapshot) throw new Error("Missing snapshot.");
      const record = live ? confirmedTurn(result.session, body, data.graph, result.replayed) : undefined;
      accept(result, current, driverId);
      retry.current = null;
      if (record?.runNow) await afterExecution(signal);
    }, read ? input.prompt || "Diagnose issues" : undefined);
  }

  function handoff() {
    if (!session) return;
    void run("Switching drivers…", async (signal) => {
      accept(await request<SessionResult>(`/api/agent-sessions/${session.id}/handoff`, signal, {
        driverId, expectedDriverId: session.activeDriver,
      }), session, driverId);
    });
  }

  function decide(approval: ApprovalRecord, decision: ApprovalDecision) {
    if (!session || !session.approvals.some((item) => item.id === approval.id && item.status === "pending_approval"
      && item.actionDigest === approval.actionDigest)) return;
    void run(decision === "approve" ? "Executing approved change…" : "Rejecting change…", async (signal) => {
      const result = await request<SessionResult>(`/api/agent-sessions/${session.id}/approvals/${approval.id}`, signal, {
        actionDigest: approval.actionDigest, decision,
      });
      const decided = result.session.approvals.find((item) => item.id === approval.id);
      if (!decided || decided.actionDigest !== approval.actionDigest || (decision === "reject"
        ? decided.status !== "rejected" : !["approved", "executed", "failed"].includes(decided.status))) {
        throw new Error("Unconfirmed approval decision.");
      }
      accept(result, session, session.activeDriver);
      if (decision === "approve") await afterExecution(signal);
    });
  }

  function remove(id: string): Promise<boolean> {
    if (!identifier(id) || removed.current.has(id) || !data?.sessions.some((item) => item.id === id)) {
      return Promise.resolve(false);
    }
    return run("Deleting chat…", async (signal) => {
      await deleteSession(id, signal);
      signal.throwIfAborted();
      if (verified.current !== scope || isSessionExpired()) throw new Error("Session changed.");
      // Ignore stale callbacks and list refreshes that still refer to the removed record.
      removed.current.add(id);
      if (retry.current?.sessionId === id) retry.current = null;
      setData((old) => old && { ...old, sessions: old.sessions.filter((item) => item.id !== id) });
      if (session?.id === id) {
        setSessionId("");
        setChoice(undefined);
      }
    });
  }

  function select(id: string) {
    if (active.current || removed.current.has(id) || (id && !data?.sessions.some((item) => item.id === id))) return;
    setSessionId(id);
    setChoice(undefined);
    setError("");
  }

  const visible = valid && owner === scope && !expired;
  return {
    data: visible ? data : null, session: visible ? session : null, driverId,
    busy: valid && !expired ? busy : "",
    error: expired ? SESSION_EXPIRED_MESSAGE : !valid ? "Choose a valid project and environment." : error,
    refresh, select, setChoice, turn, handoff, decide, stop, remove,
    canStop: visible && !!pending, pendingPrompt: visible ? pending?.prompt ?? "" : "",
    progress: visible ? pending?.progress ?? "" : "", partial: "",
  };
}
