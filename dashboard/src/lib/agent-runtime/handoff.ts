import "server-only";
import { createHash } from "node:crypto";
import { AgentError } from "./errors";
import type { AgentDriverId, AgentSession, DriverHandoffPacket } from "./types";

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
