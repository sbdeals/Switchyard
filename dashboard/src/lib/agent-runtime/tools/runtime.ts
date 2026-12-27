import "server-only";
import { createHmac, randomUUID } from "node:crypto";
import type { UnifiedContextSnapshot } from "../../context-graph/types";
import type { ProjectNode } from "../../dokploy";
import { AgentError, conflict, forbidden } from "../errors";
import { digest } from "../handoff";
import { withAgentSettings } from "../preferences";
import { toolPermission } from "../preferences-types";
import { toolDrafts, type AgentSessionStore } from "../store";
import type { AgentSession, AgentTurn, ToolCallRecord, ToolRequest } from "../types";
import { getTool, validateToolInput } from "./catalog";
import type { ToolContext } from "./contract";
import { toolPreview } from "./preview";
import { isPrivateVariable } from "./private-variable";
import { toolHandlers, toolStamp } from "./registry";

type Role = ToolContext["role"];
type Observation = { snapshot: UnifiedContextSnapshot; redact: (s: string) => string; toolRedact: (s: string) => string };
interface Runtime {
  actorId?: string;
  organizationId?: string;
  canEdit: boolean;
  store: AgentSessionStore;
  session: AgentSession;
  project: (id: string) => ProjectNode | undefined;
  revalidate: (session: AgentSession, requireEdit: boolean) => Promise<Role>;
  observe: () => Promise<Observation>;
  checkpoint: () => Promise<void>;
  signal?: AbortSignal;
}

function currentSignal(parent?: AbortSignal) {
  const deadline = AbortSignal.timeout(300_000);
  return parent ? AbortSignal.any([parent, deadline]) : deadline;
}

function choose<T>(items: T[], names: (item: T) => string[], ref: string | undefined, kind: string): T {
  const matches = ref === undefined ? items : items.filter(item =>
    names(item).some(value => !!value && value.trim().toLowerCase() === ref.trim().toLowerCase()));
  if (matches.length !== 1) throw new AgentError(409, "Choose one " + kind + " in this conversation. Use its ID if names overlap.");
  return matches[0];
}

function context(runtime: Runtime, view: Observation, record: ToolCallRecord, role: Role, fields: ToolContext["fields"]): ToolContext {
  const { session, actorId } = runtime;
  const { projectId, environmentId, activeDriver: driverId } = session;
  const project = runtime.project(projectId);
  if (!project || !actorId || project.projectId !== projectId) forbidden();
  const environments = project.environments.filter(e => !environmentId || e.environmentId === environmentId);
  const { snapshot } = view;
  return {
    projectId, projectName: project.name, environmentId, actorId, role, driverId, sessionId: session.id, callId: record.id,
    organizationId: session.organizationId ?? runtime.organizationId, snapshot, fields, signal: currentSignal(runtime.signal),
    redact: view.toolRedact,
    environment: ref => choose(environments, e => [e.environmentId, e.name], ref, "environment").environmentId,
    service: ref => choose(snapshot.services, s => [s.serviceId, s.name, s.appName], ref, "app"),
    requestStatus: id => {
      const call = session.turns.flatMap(t => t.tools ?? []).find(t => t.id === id && t.id !== record.id);
      if (call) return call.name + " · " + call.status;
      const legacy = session.approvals.find(a => a.id === id);
      if (legacy) return legacy.action.kind + " · " + legacy.status;
    },
  };
}

function binding(session: AgentSession, ctx: ToolContext, call: ToolRequest, stamp?: string) {
  const secret = process.env.SWITCHYARD_SESSION_SECRET;
  if (!secret) throw new Error("Session storage identity unavailable.");
  return createHmac("sha256", secret).update("agent-runtime:tool:v1\0").update(digest({
    actor: ctx.actorId, role: ctx.role, org: ctx.organizationId, project: ctx.projectId, name: ctx.projectName,
    environment: ctx.environmentId, session: session.id, handoff: session.handoffs.length, driver: session.activeDriver,
    graph: ctx.snapshot.graphRevision, call, stamp,
    resources: ctx.snapshot.services.map(s => [s.serviceId, s.environmentId, s.kind, s.appName]),
  })).digest("hex");
}

function approvalDigest(record: ToolCallRecord, proof: string) {
  const { id, name, preview, mode, createdAt, expiresAt, settingsRevision, graphRevision, secretField } = record;
  return digest({ id, name, preview, mode, createdAt, expiresAt, settingsRevision, graphRevision, secretField, proof });
}

const expired = (record: ToolCallRecord) => !(Date.parse(record.expiresAt) > Date.now());

async function receipt(runtime: Runtime, record: ToolCallRecord, role: Role) {
  const { session, store, actorId } = runtime;
  if (!record.decidedAt) return;
  const { status } = record;
  const skipped = status === "denied" || status === "rejected";
  await store.saveReceipt({
    approvalId: record.id, actorId: actorId ?? null, role, organizationId: session.organizationId,
    projectId: session.projectId, environmentId: session.environmentId, targetId: session.projectId, targetType: "project",
    operation: record.name, decision: skipped ? "rejected" : record.mode === "ask" || record.secretField ? "approved" : "direct",
    decidedAt: record.decidedAt, completedAt: record.completedAt,
    outcome: skipped ? "not_sent" : status === "approved" ? "unconfirmed" : status === "executed" ? "acknowledged" : "failed",
  }).catch(() => console.warn("Could not save an Agent tool receipt."));
}

function checkRole(name: string, role: Role) {
  // These tools use the server operator's credentials or folder grants.
  if (/^(?:home_|films_|papers_|machine_status$|open_problems$|give_to_coder$|publish_folder$|deploy_folder$|.*_owner_file)/.test(name)
    && role !== "owner" && role !== "admin") forbidden();
}

function checkFields(record: ToolCallRecord, fields?: ToolContext["fields"]) {
  const key = record.secretField;
  if (key === undefined ? fields !== undefined :
    !fields || Object.keys(fields).length !== 1 || !Object.hasOwn(fields, key) ||
    typeof fields[key] !== "string" || !fields[key] || fields[key].length > 16384) {
    throw new AgentError(400, "Enter only the requested private field.");
  }
}

function safeOutput(text: string, ctx: ToolContext) {
  for (const value of Object.values(ctx.fields)) {
    if (value && text.includes(value)) return "[REDACTED]";
  }
  const clean = ctx.redact(text);
  return clean.length <= 24_000 ? clean : clean.slice(0, 24_000) + "\n[Output truncated]";
}

async function claimAndRun(runtime: Runtime, record: ToolCallRecord, call: ToolRequest, ctx: ToolContext) {
  const { session, checkpoint } = runtime;
  ctx.signal.throwIfAborted();
  if (expired(record)) conflict();
  record.status = "approved";
  record.decidedAt = new Date().toISOString();
  delete toolDrafts(session)[record.id];
  // Keep the redacted command inspectable even for automatic runs. The
  // separate cross-chat receipt contains neither arguments nor output.
  record.preview = call.name === "run_in_app" ? toolPreview(call, ctx.redact) : "";
  await checkpoint();
  await receipt(runtime, record, ctx.role);
  try {
    if (await runtime.revalidate(session, getTool(call.name).risk !== "look") !== ctx.role || expired(record)) conflict();
    ctx.signal.throwIfAborted();
  } catch (error) {
    record.status = "failed";
    record.output = "Authorization changed or the request stopped before dispatch.";
    record.completedAt = new Date().toISOString();
    await checkpoint();
    await receipt(runtime, record, ctx.role);
    throw error;
  }
  try {
    const target = call.name === "delete_app" ? ctx.service(String(call.input.app)).serviceId : undefined;
    const result = await toolHandlers[call.name](call.input, ctx);
    record.output = safeOutput(result.text, ctx);
    record.status = result.ok === false ? "failed" : "executed";
    if (target && record.status === "executed") record.removedServiceId = target;
  } catch (error) {
    record.status = "failed";
    record.output = error instanceof AgentError ? safeOutput(error.message, ctx)
      : "The tool did not confirm an outcome. Check the target before trying again.";
  }
  record.completedAt = new Date().toISOString();
  await checkpoint();
  await receipt(runtime, record, ctx.role);
  return record;
}

export function requestTool(runtime: Runtime, turn: AgentTurn, request: ToolRequest, revision: string, graphRevision: string) {
  const { session, store, canEdit } = runtime;
  const { name } = request;
  const input = validateToolInput(name, request.input);
  const call = { name, input };
  return withAgentSettings(store, session.projectId, canEdit, async settings => {
    if (settings.revision !== revision) conflict();
    const mode = toolPermission(settings, name);
    const view = await runtime.observe();
    if (view.snapshot.graphRevision !== graphRevision) conflict();
    const role = await runtime.revalidate(session, mode !== "deny" && getTool(name).risk !== "look");
    const now = Date.now();
    const record: ToolCallRecord = {
      id: randomUUID(), name, mode, preview: "", actionDigest: "", settingsRevision: revision,
      graphRevision: view.snapshot.graphRevision, createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 15 * 60_000).toISOString(), status: "pending_approval",
    };
    (turn.tools ??= []).push(record);
    if (mode === "deny") {
      record.status = "denied";
      record.decidedAt = record.createdAt;
      record.output = "Blocked by your tool permissions.";
      record.actionDigest = approvalDigest(record, "");
      await runtime.checkpoint();
      await receipt(runtime, record, role);
      return record;
    }
    checkRole(name, role);
    const ctx = context(runtime, view, record, role, {});
    if (name === "restore_backup") input.copy = await (await import("./backups")).resolveBackup(input, ctx);
    const variables = input.set ?? input.variables;
    if (variables && typeof variables === "object" && Object.entries(variables).some(([key, value]) =>
      typeof value === "string" && isPrivateVariable(key, value))) {
      throw new AgentError(400, "Enter credentials with Request a secret.");
    }
    if (name === "give_to_coder" && !input.who) input.who = await (await import("./coder")).resolveCoder(input, ctx);
    const stamp = await toolStamp(name, input, ctx);
    ctx.expectedStamp = stamp;
    if (name === "ask_for_secret") {
      if (typeof input.name !== "string" || view.toolRedact(input.name) !== input.name || !/^[a-zA-Z_]\w{0,79}$/.test(input.name)) {
        throw new AgentError(400, "Choose a valid environment variable name.");
      }
      record.secretField = input.name;
    }
    const proof = binding(session, ctx, call, stamp);
    if (mode === "ask" || record.secretField) {
      record.preview = toolPreview(call, view.toolRedact);
      record.actionDigest = approvalDigest(record, proof);
      toolDrafts(session)[record.id] = { input, stamp, binding: proof };
      ctx.signal.throwIfAborted();
      await runtime.checkpoint();
      return record;
    }
    record.actionDigest = approvalDigest(record, proof);
    return claimAndRun(runtime, record, call, ctx);
  });
}

export async function decideTool(
  runtime: Runtime, record: ToolCallRecord,
  decision: { decision: "approve" | "reject"; actionDigest: string; fields?: ToolContext["fields"] },
) {
  const { session } = runtime;
  const draft = toolDrafts(session)[record.id];
  if (record.status !== "pending_approval" || !draft || decision.actionDigest !== record.actionDigest ||
      approvalDigest(record, draft.binding) !== decision.actionDigest) conflict();
  if (decision.decision === "reject") {
    const role = await runtime.revalidate(session, false);
    record.status = "rejected";
    record.decidedAt = new Date().toISOString();
    record.preview = "";
    delete toolDrafts(session)[record.id];
    await runtime.checkpoint();
    await receipt(runtime, record, role);
    return;
  }
  if (decision.decision !== "approve" || expired(record)) conflict();
  checkFields(record, decision.fields);
  const { name } = record;
  const call = { name, input: validateToolInput(name, draft.input) };
  await withAgentSettings(runtime.store, session.projectId, runtime.canEdit, async settings => {
    const mode = toolPermission(settings, name);
    if (settings.revision !== record.settingsRevision || mode === "deny" || mode !== record.mode) conflict();
    const view = await runtime.observe();
    const role = await runtime.revalidate(session, getTool(name).risk !== "look");
    checkRole(name, role);
    const ctx = context(runtime, view, record, role, decision.fields ?? {});
    if (view.snapshot.graphRevision !== record.graphRevision || draft.binding !== binding(session, ctx, call, draft.stamp)) conflict();
    if (toolPreview(call, view.toolRedact) !== record.preview || await toolStamp(name, call.input, ctx) !== draft.stamp) conflict();
    ctx.expectedStamp = draft.stamp;
    await claimAndRun(runtime, record, call, ctx);
  });
}
