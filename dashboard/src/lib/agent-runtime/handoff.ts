import "server-only";
import { createHash } from "node:crypto";
import { AgentError } from "./errors";
import type { ServiceContextNode, UnifiedContextSnapshot } from "../context-graph/types";
import type { AgentDriverId, AgentSession, AgentTurn, DriverHandoffPacket, DriverInput, TurnKind } from "./types";

/** JSON wire objects only. Key order must not affect a checkpoint or intent. */
export function digest(value: unknown): string {
  const canonical = JSON.stringify(value, (_, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : item);
  return "sha256:" + createHash("sha256").update(canonical).digest("hex");
}

/** Only server-derived findings and resource decisions cross driver boundaries. */
export function sessionSummary(session: AgentSession): string[] {
  return [
    ...session.turns.slice(-6).map(({ artifact }) => `${artifact.kind} — ${artifact.summary}`),
    ...session.approvals.slice(-6).map(({ action, status }) =>
      `${action.kind} on ${action.targetId} in ${action.environmentId} — ${status}`),
  ];
}

/** Require a whole display name, never a substring such as "api" in "payments-api". */
export function mentionsService(prompt: string, name: string) {
  if (!name.trim() || name.includes("[REDACTED]")) return false;
  const literal = name.trim().replace(/[.*+?^$()|[\]{}\\]/g, "\\$&");
  return new RegExp("(?<![\\p{L}\\p{N}_.-])" + literal + "(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])", "iu").test(prompt);
}

// Conservative read questions only. An unfamiliar request stays a new question.
function followsUp(prompt: string) {
  const question = prompt.toLowerCase().replace(/\s+/g, " ").replace(/[?!. ]+$/, "");
  return /^what (?:changed|happened) (?:just |right )?(?:before|after|since) (?:that|then|it(?: stopped| failed| crashed)?)$/.test(question)
    || /^(?:why did it (?:stop|fail|crash)|is it (?:still )?(?:running|down|healthy)|what (?:about|happened to) it|what are its dependencies)$/.test(question);
}

// Include the handoff count so switching away and back cannot revive a reference.
function binding(session: AgentSession, service: ServiceContextNode) {
  return digest([session.id, session.organizationId, session.projectId, session.environmentId,
    session.activeDriver, session.handoffs.length, service.serviceId, service.environmentId, service.kind, service.engine]);
}

/** Resolve against the current authorized snapshot. No transcript search or inferred write targets. */
export function readContext(session: AgentSession, snapshot: UnifiedContextSnapshot, kind: TurnKind, prompt: string): {
  focus?: DriverInput["focus"]; readFocus?: AgentTurn["readFocus"];
} {
  if (kind === "plan" || !prompt) return {};
  const clarify = { focus: "clarify" } as const;
  if (snapshot.scope.projectId !== session.projectId || snapshot.scope.environmentId !== session.environmentId) return clarify;
  const previous = session.turns.at(-1);
  const prior = previous?.readFocus;
  if (followsUp(prompt)) {
    if (!prior || previous.driverId !== session.activeDriver || previous.cursor.policyRevision !== snapshot.policyRevision
      || previous.source !== (session.activeDriver === "builtin" ? "builtin" : "external")) return clarify;
    const current = snapshot.services.find(s => s.serviceId === prior.serviceId);
    if (!current || prior.binding !== binding(session, current)) return clarify;
    return { focus: { serviceId: current.serviceId, previous: { status: prior.status, health: prior.health } } };
  }
  const named = snapshot.services.filter(s => mentionsService(prompt, s.name));
  if (new Set(named.map(s => s.name.trim().toLowerCase())).size !== named.length) return clarify;
  if (named.length !== 1) return {};
  const [service] = named;
  const { serviceId, status, health } = service;
  return { focus: { serviceId }, readFocus: { serviceId, status, health, binding: binding(session, service) } };
}

function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

/** Called while holding the session lock. The cursor stays at the last reviewed turn. */
export function handoffSessionDriver(session: AgentSession, toDriver: AgentDriverId): DriverHandoffPacket {
  if (session.activeDriver === toDriver) throw new AgentError(409, "This driver is already active.");
  if (session.handoffs.length >= 100) throw new AgentError(409, "Handoff limit reached. Start a new session.");
  const now = Date.now();
  const checkpoint: Omit<DriverHandoffPacket, "digest"> = {
    version: 1,
    sessionId: session.id,
    scope: { projectId: session.projectId, environmentId: session.environmentId },
    fromDriver: session.activeDriver,
    toDriver,
    createdAt: new Date(now).toISOString(),
    cursor: session.cursor,
    summary: sessionSummary(session),
    openArtifacts: session.turns.filter((t) => t.kind === "diagnose").map((t) => t.artifact),
    pendingApprovalIds: session.approvals.filter((a) => a.status === "pending_approval"
      && Date.parse(a.expiresAt) > now).map((a) => a.id),
  };
  const packet = freeze({ ...structuredClone(checkpoint), digest: digest(checkpoint) });
  session.handoffs.push(packet);
  session.activeDriver = toDriver;
  return packet;
}
