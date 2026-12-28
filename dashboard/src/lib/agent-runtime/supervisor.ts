import "server-only";
import { randomUUID } from "node:crypto";
import { buildContextGraph } from "../context-graph/builder";
import type { UnifiedContextSnapshot } from "../context-graph/types";
import { sessionExpiredResult } from "../session-action-error";
import { prepareAction, serviceType } from "./actions";
import { preference, runSelected } from "../ai-connections/runtime";
import { isRegistryDriver } from "./types";
import { errorLines, runDriverTurn } from "./drivers";
import { AgentError, conflict, forbidden } from "./errors";
import { digest, handoffSessionDriver, sessionSummary } from "./handoff";
import type { AgentSessionStore } from "./store";
import type {
  AgentDriverId, AgentScope, AgentSession, ApprovalDecision, ApprovalRecord,
  DiagnosisArtifact, ProposedAction, ReadAction, TurnKind, TurnRequest,
} from "./types";

const APPROVAL_TTL_MS = 15 * 60_000;
const readActions: Record<TurnKind, ReadAction> = {
  ask: "context.read", diagnose: "diagnosis.run", plan: "plan.propose",
};

function attach(session: AgentSession, snapshot: UnifiedContextSnapshot) {
  session.cursor = snapshot.cursor;
  session.snapshots.push(snapshot.cursor);
  for (const node of snapshot.services) {
    const type = serviceType(node);
    if (!session.resources.some((r) => r.serviceId === node.serviceId && r.type === type && r.environmentId === node.environmentId)) {
      session.resources.push({ serviceId: node.serviceId, environmentId: node.environmentId, type });
    }
  }
}

function finding(snapshot: UnifiedContextSnapshot, kind: TurnKind): DiagnosisArtifact {
  const { services, edges, pendingChanges, graphRevision } = snapshot;
  const flagged = services.filter((s) => s.status === "error" || s.health === "degraded"
    || s.health === "not-running" || s.deployments[0]?.status === "error" || errorLines(snapshot, s.serviceId));
  const serviceIds = flagged.map((s) => s.serviceId);
  const summary = [
    `${services.length} services, ${edges.length} dependencies`,
    `${serviceIds.length} flagged${serviceIds.length ? " (" + serviceIds.slice(0, 5).join(", ") + ")" : ""}`,
    pendingChanges.status === "available" ? `${pendingChanges.count} pending settings` : "pending settings unknown",
  ].join(" · ");
  return { id: randomUUID(), kind: readActions[kind], graphRevision, serviceIds, summary };
}

function intentDigest(session: AgentSession, { id, expiresAt, action }: Pick<ApprovalRecord, "id" | "expiresAt" | "action">) {
  return digest({ sessionId: session.id, projectId: session.projectId, environmentId: session.environmentId, id, expiresAt, action });
}

function stage(session: AgentSession, action: ProposedAction): string {
  const now = Date.now();
  const intent = { id: randomUUID(), expiresAt: new Date(now + APPROVAL_TTL_MS).toISOString(), action };
  session.approvals.push({
    ...intent, createdAt: new Date(now).toISOString(), status: "pending_approval",
    actionDigest: intentDigest(session, intent),
  });
  return intent.id;
}

function checkDriver(session: AgentSession, expected?: AgentDriverId) {
  if (expected && session.activeDriver !== expected) throw new AgentError(409, "Driver changed. Refresh the session.");
}

export interface DecisionRequest {
  decision: ApprovalDecision;
  actionDigest: string;
  reason?: string;
}

/** One request, one verified principal. Every read and locked write checks current scope. */
export class AgentSupervisor {
  constructor(
    private readonly store: AgentSessionStore,
    private readonly hasAccess: (scope: AgentScope, resources?: AgentSession["resources"]) => boolean,
    private readonly canEdit: boolean,
    private readonly actorId?: string,
    private readonly secrets: readonly string[] = [],
    private readonly organization: (projectId: string) => string | undefined = () => undefined,
    private readonly connectionOrg?: string,
  ) {}

  private async observe(scope: AgentScope, includeLogs = false) {
    const { projectId, environmentId } = scope;
    let redact: ((text: string) => string) | undefined;
    const snapshot = await buildContextGraph({ projectId, environmentId, includeLogs }, (fn) => { redact = fn; }, this.secrets);
    if (!redact || snapshot.scope.projectId !== projectId || snapshot.scope.environmentId !== environmentId
      || !this.hasAccess(scope, snapshot.services.map((s) => ({
        serviceId: s.serviceId, environmentId: s.environmentId, type: serviceType(s),
      })))) forbidden();
    return { snapshot, redact };
  }

  private authorize = (session: AgentSession) => {
    if (!this.hasAccess(session, session.resources)) forbidden();
  };

  async preferred(scope: AgentScope) {
    if (!this.canEdit || !this.connectionOrg || !this.hasAccess(scope)) return;
    return preference(this.connectionOrg, scope.projectId);
  }

  private async checkedDriver(scope: AgentScope, id?: AgentDriverId): Promise<AgentDriverId> {
    if (isRegistryDriver(id) || id === "builtin") return id;
    const choice = await this.preferred(scope);
    const current = typeof choice === "string" ? choice : choice?.id;
    if (id && id !== current) throw new AgentError(409, "AI connection changed. Refresh the session.");
    return current ?? "builtin";
  }

  async create(scope: AgentScope, driverId?: AgentDriverId) {
    if (!this.hasAccess(scope)) forbidden();
    const activeDriver = await this.checkedDriver(scope, driverId);
    const { snapshot } = await this.observe(scope);
    const now = new Date().toISOString();
    const session: AgentSession = {
      projectId: scope.projectId, environmentId: scope.environmentId, organizationId: this.organization(scope.projectId), id: randomUUID(),
      activeDriver, createdAt: now, updatedAt: now, cursor: snapshot.cursor,
      snapshots: [], resources: [], turns: [], handoffs: [], approvals: [],
    };
    attach(session, snapshot);
    this.authorize(session);
    await this.store.create(session);
    return { session, snapshot };
  }

  async list(scope: AgentScope) {
    // checkedScope already verified the caller's project tree. A change
    // of active organization must not reveal even that a session exists.
    if (!this.hasAccess(scope)) return [];
    const sessions = await this.store.list(scope);
    return sessions.filter((s) => this.hasAccess(s, s.resources));
  }

  async get(id: string) {
    const session = await this.store.get(id);
    this.authorize(session);
    return session;
  }

  delete(id: string) {
    return this.store.delete(id, this.authorize);
  }

  handoff(id: string, driverId: AgentDriverId, expectedDriverId?: AgentDriverId) {
    return this.store.update(id, async (session) => {
      this.authorize(session);
      checkDriver(session, expectedDriverId);
      return { session, packet: handoffSessionDriver(session, await this.checkedDriver(session, driverId)) };
    });
  }

  turn(id: string, input: TurnRequest, signal?: AbortSignal) {
    return this.store.update(id, async (session) => {
      this.authorize(session);
      checkDriver(session, input.expectedDriverId);
      if (session.turns.length >= 100) throw new AgentError(409, "Turn limit reached. Start a new session.");
      const { snapshot, redact } = await this.observe(session, input.kind === "diagnose");
      attach(session, snapshot);
      this.authorize(session);
      const prompt = redact(input.prompt?.trim() ?? "");
      const action = input.kind === "plan"
        ? (await prepareAction(snapshot, input, randomUUID(), redact))?.action : undefined;
      const org = this.connectionOrg;
      const result = await runDriverTurn(session.activeDriver, {
        kind: input.kind, snapshot, prompt, history: sessionSummary(session),
        plan: action && { kind: action.kind, targetName: action.targetName, risk: action.risk },
      }, this.actorId, redact, this.canEdit, org
        ? (driver, instructions, prompt) => runSelected(org, session.projectId, driver, instructions, prompt, signal)
        : undefined);
      session.turns.push({
        id: randomUUID(), createdAt: new Date().toISOString(), kind: input.kind, driverId: session.activeDriver,
        cursor: snapshot.cursor, prompt, response: result.text, source: result.source,
        artifact: finding(snapshot, input.kind), approvalIds: action ? [stage(session, action)] : [],
      });
      return { session, snapshot };
    });
  }

  decide(id: string, approvalId: string, input: DecisionRequest) {
    return this.store.update(id, async (session, checkpoint) => {
      this.authorize(session);
      const record = session.approvals.find((item) => item.id === approvalId);
      if (!record || record.status !== "pending_approval" || record.actionDigest !== input.actionDigest
        || intentDigest(session, record) !== input.actionDigest || !(Date.parse(record.expiresAt) > Date.now())) conflict();

      if (input.decision === "reject") {
        if (input.reason) record.reason = (await this.observe(session)).redact(input.reason).slice(0, 500);
        if (Date.parse(record.expiresAt) <= Date.now()) conflict();
        record.status = "rejected";
        record.decidedAt = new Date().toISOString();
        return { session };
      }
      if (input.decision !== "approve") conflict();
      if (!this.canEdit) forbidden();
      const { snapshot, redact } = await this.observe(session);
      const action = record.action;
      if (snapshot.graphRevision !== action.graphRevision) conflict();
      const prepared = await prepareAction(snapshot, {
        kind: "plan", action: action.kind,
        ...(action.kind === "blueprint.apply" ? { templateId: action.targetId } : { targetServiceId: action.targetId }),
        ...(action.kind === "env.update" ? {
          envKey: action.envKey, referenceScope: action.referenceScope, referenceKey: action.referenceKey,
        } : {}),
      }, action.idempotencyKey, redact);
      if (!prepared || digest(prepared.action) !== digest(action) || !(Date.parse(record.expiresAt) > Date.now())) conflict();

      record.status = "approved";
      record.decidedAt = new Date().toISOString();
      // A crash or ambiguous timeout after this point must never cause a retry.
      await checkpoint();
      if (Date.parse(record.expiresAt) <= Date.now()) {
        record.status = "failed";
        record.completedAt = new Date().toISOString();
        await checkpoint();
        conflict();
      }
      try {
        await prepared.execute();
        record.status = "executed";
      } catch (error) {
        // Never persist a backend message. A failed request may have taken effect.
        record.status = "failed";
        if (sessionExpiredResult(error) || (error instanceof Error && "status" in error
          && (error.status === 401 || error.status === 403))) {
          record.completedAt = new Date().toISOString();
          await checkpoint();
          throw error;
        }
      }
      record.completedAt = new Date().toISOString();
      return { session };
    });
  }
}
