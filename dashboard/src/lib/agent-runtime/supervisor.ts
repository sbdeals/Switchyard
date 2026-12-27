import "server-only";
import { createHmac, randomUUID } from "node:crypto";
import { buildContextGraph } from "../context-graph/builder";
import type { UnifiedContextSnapshot } from "../context-graph/types";
import { sessionExpiredResult } from "../session-action-error";
import { prepareAction, serviceType } from "./actions";
import { preference, runSelected } from "../ai-connections/runtime";
import { isRegistryDriver } from "./types";
import { errorLines, runDriverTurn } from "./drivers";
import { AgentError, conflict, forbidden } from "./errors";
import { digest, handoffSessionDriver, readContext, sessionSummary } from "./handoff";
import { readAgentSettings, withAgentSettings } from "./preferences";
import type { AgentSettings } from "./preferences-types";
import type { ActionReceipt } from "./receipts";
import type { AgentSessionStore } from "./store";
import type {
  AgentDriverId, AgentScope, AgentSession, ApprovalDecision, ApprovalRecord,
  DiagnosisArtifact, ProposedAction, ReadAction, TurnKind, TurnPhase, TurnRequest,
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

function intentDigest(session: AgentSession, { id, expiresAt, action, runNow }: Pick<ApprovalRecord, "id" | "expiresAt" | "action" | "runNow">) {
  return digest({ sessionId: session.id, projectId: session.projectId, environmentId: session.environmentId, id, expiresAt, action, runNow });
}

function stage(session: AgentSession, action: ProposedAction, runNow?: true): ApprovalRecord {
  const now = Date.now();
  const intent = { id: randomUUID(), expiresAt: new Date(now + APPROVAL_TTL_MS).toISOString(), action, runNow };
  const record: ApprovalRecord = {
    ...intent, createdAt: new Date(now).toISOString(), status: "pending_approval",
    actionDigest: intentDigest(session, intent),
  };
  session.approvals.push(record);
  return record;
}

function checkApproval(session: AgentSession, record: ApprovalRecord | undefined, expected: string): asserts record is ApprovalRecord {
  if (!record || record.status !== "pending_approval" || record.actionDigest !== expected
    || intentDigest(session, record) !== expected || !(Date.parse(record.expiresAt) > Date.now())) conflict();
}

function allowChange(settings: AgentSettings, input?: TurnRequest) {
  if (!settings.canEdit || (settings.access !== "ask" && settings.access !== "full")) forbidden();
  if (input?.runNow && settings.access !== "full") forbidden();
  if ((input?.runNow || input?.settingsRevision !== undefined) && input.settingsRevision !== settings.revision) {
    throw new AgentError(409, "Agent settings changed. Refresh and try again.");
  }
}

/** Bind retries to the exact request without persisting a guessable hash of secrets in a prompt. */
function fingerprint(session: AgentSession, input: TurnRequest) {
  const secret = process.env.SWITCHYARD_SESSION_SECRET;
  if (!secret) throw new Error("Session storage identity unavailable.");
  // JSON clients can omit the driver assertion. Bind to the actual checked
  // driver so an equivalent streaming retry still resolves to the same turn.
  return createHmac("sha256", secret).update("agent-runtime:request:v1\0")
    .update(digest({ sessionId: session.id, ...input, expectedDriverId: session.activeDriver })).digest("hex");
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
    private readonly revalidate: (session: AgentSession, requireEdit: boolean) => Promise<ActionReceipt["role"]>,
    private readonly actorId?: string,
    private readonly secrets: readonly string[] = [],
    private readonly organization: (projectId: string) => string | undefined = () => undefined,
    private readonly connectionOrg?: string,
    private readonly role: ActionReceipt["role"] = "unknown",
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

  async receipts(scope: AgentScope) {
    if (!this.hasAccess(scope)) forbidden();
    const organizationId = this.organization(scope.projectId);
    return (await this.store.readReceipts()).filter(entry => {
      if (entry.actorId !== (this.actorId ?? null) || entry.organizationId !== organizationId
        || entry.projectId !== scope.projectId || (scope.environmentId && entry.environmentId !== scope.environmentId)) return false;
      const { projectId, environmentId, targetId, targetType } = entry;
      return this.hasAccess({ projectId, environmentId }, targetType === "template"
        ? [] : [{ serviceId: targetId, environmentId, type: targetType }]);
    });
  }

  private async recordDecision(
    session: AgentSession, record: ApprovalRecord, role: ActionReceipt["role"], outcome: ActionReceipt["outcome"],
  ) {
    const { action, id, decidedAt, completedAt, runNow, status } = record;
    if (!decidedAt) return;
    const { targetId, environmentId, kind } = action;
    const targetType = kind === "blueprint.apply" ? "template" : session.resources.findLast(resource =>
      resource.serviceId === targetId && resource.environmentId === environmentId)?.type;
    // A receipt is evidence only. Its failure cannot grant, repeat, prevent
    // or change the observed outcome of a request in the one-shot journal.
    await this.store.saveReceipt({
      approvalId: id, actorId: this.actorId ?? null, role, organizationId: session.organizationId,
      projectId: session.projectId, environmentId, targetId, targetType,
      templateVersion: action.kind === "blueprint.apply" ? action.templateVersion : undefined,
      operation: kind, decision: status === "rejected" ? "rejected" : runNow ? "direct" : "approved",
      decidedAt, completedAt, outcome,
    }).catch(() => console.warn("Could not save an Agent action receipt."));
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

  turn(id: string, input: TurnRequest, signal?: AbortSignal, progress?: (phase: TurnPhase, characters?: number) => void) {
    // Once a durable claim exists, we must record the actual outcome even if
    // the browser goes away. Until then, an abort invalidates the entire turn.
    let claimed = false;
    const guard = () => {
      if (!claimed && signal?.aborted) throw new DOMException("Turn stopped.", "AbortError");
    };
    return this.store.update(id, async (session, checkpoint, unchanged) => {
      guard();
      this.authorize(session);
      checkDriver(session, input.expectedDriverId);
      const requestId = input.requestId;
      const requestFingerprint = requestId && fingerprint(session, input);
      const previous = requestId && session.turns.find(turn => turn.requestId === requestId);
      if (previous && previous.requestFingerprint !== requestFingerprint) {
        throw new AgentError(409, "Request ID already used for a different turn.");
      }
      if (!previous) {
        if (session.turns.length >= 100) throw new AgentError(409, "Turn limit reached. Start a new session.");
        if (input.kind === "plan") {
          if (input.runNow && (!requestId || !input.settingsRevision || !input.action
            || !(input.action === "blueprint.apply" ? input.templateId : input.targetServiceId))) {
            throw new AgentError(400, "Choose an action and target before executing.");
          }
          allowChange(await readAgentSettings(this.store, session.projectId, this.canEdit), input);
        }
      }
      guard();
      progress?.("context");
      const { snapshot, redact } = await this.observe(session, input.kind === "diagnose");
      guard();
      if (previous) {
        // A replay returns the journal plus a current view, without updating
        // its timestamp, contacting the model or touching the action again.
        const view = { ...session, resources: [...session.resources], snapshots: [] };
        attach(view, snapshot);
        await this.revalidate(view, false);
        guard();
        unchanged();
        return { session, snapshot, replayed: true as const };
      }
      attach(session, snapshot);
      this.authorize(session);
      const prompt = redact(input.prompt?.trim() ?? "");
      const action = input.kind === "plan"
        ? (await prepareAction(snapshot, input, randomUUID(), redact)).action : undefined;
      if (this.canEdit && session.activeDriver !== "builtin") await this.revalidate(session, true);
      guard();
      progress?.("driver");
      const org = this.connectionOrg;
      const { focus, readFocus } = readContext(session, snapshot, input.kind, prompt);
      const result = await runDriverTurn(session.activeDriver, {
        kind: input.kind, snapshot, prompt, focus, history: focus ? [] : sessionSummary(session),
        plan: action && { kind: action.kind, targetName: action.targetName, risk: action.risk },
      }, this.actorId, redact, this.canEdit, org
        ? (driver, instructions, prompt, signal) => runSelected(org, session.projectId, driver, instructions, prompt, signal)
        : undefined, signal, progress && (characters => progress("driver", characters)));
      guard();
      const record = action && stage(session, action, input.runNow);
      session.turns.push({
        id: randomUUID(), requestId, requestFingerprint, createdAt: new Date().toISOString(),
        kind: input.kind, driverId: session.activeDriver, cursor: snapshot.cursor, prompt, response: result.text,
        source: result.source, readFocus, artifact: finding(snapshot, input.kind), approvalIds: record ? [record.id] : [],
      });
      if (!record) {
        await this.revalidate(session, result.source === "external");
        guard();
        progress?.("saving");
      } else if (input.runNow) {
        await this.execute(session, record, async () => {
          await checkpoint();
          claimed = true;
        }, input, signal);
      } else {
        // Lock order throughout is session, then settings. Never hold a
        // settings lock over model inference, so access can be downgraded.
        await withAgentSettings(this.store, session.projectId, this.canEdit, async settings => {
          allowChange(settings, input);
          await this.revalidate(session, true);
          await checkpoint();
          unchanged();
        });
      }
      return { session, snapshot };
    }, guard);
  }

  decide(id: string, approvalId: string, input: DecisionRequest) {
    return this.store.update(id, async (session, checkpoint, unchanged) => {
      this.authorize(session);
      const record = session.approvals.find((item) => item.id === approvalId);
      checkApproval(session, record, input.actionDigest);

      if (input.decision === "reject") {
        if (input.reason) record.reason = (await this.observe(session)).redact(input.reason).slice(0, 500);
        if (Date.parse(record.expiresAt) <= Date.now()) conflict();
        record.status = "rejected";
        record.decidedAt = new Date().toISOString();
        await checkpoint();
        unchanged();
        await this.recordDecision(session, record, this.role, "not_sent");
        return { session };
      }
      if (input.decision !== "approve" || record.runNow) conflict();
      allowChange(await readAgentSettings(this.store, session.projectId, this.canEdit));
      await this.execute(session, record, checkpoint);
      return { session };
    });
  }

  /** Both forms of explicit authorization use the same scope, revision,
   * configuration, expiry and durable one-shot checks before dispatch. */
  private async execute(
    session: AgentSession, record: ApprovalRecord, checkpoint: () => Promise<void>,
    immediate?: TurnRequest, signal?: AbortSignal,
  ) {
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
    if (digest(prepared.action) !== digest(action)) conflict();

    await withAgentSettings(this.store, session.projectId, this.canEdit, async settings => {
      allowChange(settings, immediate);
      const role = await this.revalidate(session, true);
      checkApproval(session, record, record.actionDigest);
      record.status = "approved";
      record.decidedAt = new Date().toISOString();
      // A crash or ambiguous timeout after this point must never cause a retry.
      await checkpoint();
      await this.recordDecision(session, record, role, "unconfirmed");
      try {
        await this.revalidate(session, true);
        if (Date.parse(record.expiresAt) <= Date.now()) conflict();
        if (signal?.aborted) throw new DOMException("Turn stopped.", "AbortError");
      } catch (error) {
        record.status = "failed";
        record.completedAt = new Date().toISOString();
        await this.recordDecision(session, record, role, "not_sent");
        await checkpoint();
        throw error;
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
          await this.recordDecision(session, record, role, "failed");
          await checkpoint();
          throw error;
        }
      }
      record.completedAt = new Date().toISOString();
      await this.recordDecision(session, record, role, record.status === "executed" ? "acknowledged" : "failed");
    });
  }
}
