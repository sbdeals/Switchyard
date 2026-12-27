import "server-only";
import { randomUUID } from "node:crypto";
import { readState, updateState } from "../../platform/state";
import { SESSION_COOKIE } from "../../session-cookie";
import { canEditWorkspace } from "../../workspace-access";
import { AgentError, conflict, forbidden } from "../errors";
import { readAgentSettings } from "../preferences";
import { toolPermission } from "../preferences-types";
import type { AgentDriverId, AgentScope, AgentTurn } from "../types";
import type { ToolContext, ToolHandlers, ToolInput } from "./contract";
import { accountScope, dropTaskToken, taskToken } from "./task-sessions";
import { nextTaskTime, parseTask, taskFrequency, type TaskPlan } from "./task-time";
export { rememberTaskSession, taskSessionCurrent } from "./task-sessions";

export const TASK_NAMESPACE = "agent-tasks";
const HOUR = 3_600_000;
type Outcome = "unconfirmed" | "missed" | "access denied" | "failed" | "awaiting approval" | "answered" | "built-in report" | "built-in fallback";
interface Run {
  id: string;
  due: number;
  outcome: Outcome;
  sessionId?: string;
}
interface Task extends TaskPlan, AgentScope {
  id: string;
  driverId: AgentDriverId;
  nextAt: number | null;
  last?: Run;
}

const empty = (): Task[] => [];
const read = (scope: string) => readState(TASK_NAMESPACE, scope, empty);
function edit<T>(scope: string, operation: (items: Task[]) => T) {
  return updateState(TASK_NAMESPACE, scope, empty, operation);
}

function authorized(ctx: ToolContext, edit: boolean) {
  ctx.signal.throwIfAborted();
  if ((edit && !canEditWorkspace(ctx.role)) || ctx.projectId !== ctx.snapshot.scope.projectId
    || ctx.environmentId !== ctx.snapshot.scope.environmentId) forbidden();
  return accountScope(ctx.actorId, ctx.organizationId);
}

function inScope(task: Task, ctx: ToolContext) {
  return task.projectId === ctx.projectId && task.environmentId === ctx.environmentId;
}

function selected(tasks: Task[], input: ToolInput, ctx: ToolContext) {
  if (typeof input.task !== "string" || !input.task.trim() || input.task.length > 80) {
    throw new AgentError(400, "Choose a task name or ID.");
  }
  const name = input.task.trim();
  const visible = tasks.filter(task => inScope(task, ctx));
  const byId = visible.find(task => task.id === name);
  if (byId) return byId;
  const matches = visible.filter(task => task.title.toLowerCase() === name.toLowerCase());
  if (!matches.length) throw new AgentError(404, "No matching task in this workspace.");
  if (matches.length !== 1) throw new AgentError(409, "Several tasks have that name. Choose an ID from planned_tasks.");
  return matches[0];
}

/** Bind an approval to the task that existed at review, even when a name is reused. */
export async function taskStamp(input: ToolInput, ctx: ToolContext): Promise<string> {
  return selected(await read(authorized(ctx, true)), input, ctx).id;
}

const time = (at: number) => new Date(at).toISOString();
function about(task: Task) {
  const { title, id, nextAt, last } = task;
  return `${title} (${id}) · ${taskFrequency(task)} · ${nextAt ? "next " + time(nextAt) : "no further runs"}`
    + (last ? ` · last scheduled for ${time(last.due)}, ${last.outcome}` : "")
    + (last?.sessionId ? ` · chat ${last.sessionId}` : "");
}

export const taskTools: ToolHandlers = {
  async plan_task(input, ctx) {
    const scope = authorized(ctx, true);
    const plan = parseTask(input);
    if (ctx.redact(plan.title) !== plan.title || ctx.redact(plan.task) !== plan.task) {
      throw new AgentError(400, "Remove private values and formatting from the task before scheduling it.");
    }
    const task = await edit(scope, items => {
      ctx.signal.throwIfAborted();
      const nextAt = nextTaskTime(plan, Date.now());
      if (nextAt === null) throw new AgentError(400, "Choose a future date and time in UTC.");
      const task = {
        ...plan, id: randomUUID(), projectId: ctx.projectId, environmentId: ctx.environmentId,
        driverId: ctx.driverId, nextAt,
      };
      items.push(task);
      return task;
    });
    return { text: ctx.redact(`Scheduled ${about(task)}. Results appear in Agent chats. Runs require a current sign-in. Open Agent again after signing in or restarting the server.`
      + (process.env.SWITCHYARD_STORE_URL ? "" : " Without persistent storage, schedules end on server restart.")) };
  },

  async planned_tasks(_input, ctx) {
    const tasks = (await read(authorized(ctx, false))).filter(task => inScope(task, ctx));
    return { text: ctx.redact(tasks.map(about).join("\n") || "There are no scheduled tasks.") };
  },

  async cancel_task(input, ctx) {
    return edit(authorized(ctx, true), tasks => {
      ctx.signal.throwIfAborted();
      const task = selected(tasks, input, ctx);
      if (ctx.expectedStamp !== undefined && task.id !== ctx.expectedStamp) conflict();
      tasks.splice(tasks.indexOf(task), 1);
      return { text: ctx.redact(`Removed "${task.title}" (${task.id}). Any run already started may finish.`) };
    });
  },
};

// Reserve one occurrence before model or tool I/O. Another worker observing
// the same time cannot run it, even after a crash or an ambiguous response.
function reserve(scope: string, task: Task, token: string) {
  return edit(scope, items => {
    if (taskToken(scope) !== token) return;
    const item = items.find(item => item.id === task.id);
    const now = Date.now();
    if (!item || item.nextAt === null || item.nextAt !== task.nextAt || item.nextAt > now) return;
    const due = item.nextAt;
    item.nextAt = nextTaskTime(item, now);
    const missed = now - due >= (item.every === "once" ? 24 : 12) * HOUR;
    const run: Run = { id: randomUUID(), due, outcome: missed ? "missed" : "unconfirmed" };
    item.last = run;
    if (!missed) return run;
  });
}

function outcome(turn: AgentTurn): Outcome {
  if (turn.tools?.some(tool => tool.status === "pending_approval")) return "awaiting approval";
  if (turn.tools?.some(tool => tool.status === "denied")) return "access denied";
  if (turn.tools?.some(tool => tool.status !== "executed")) return "failed";
  if (turn.source === "builtin") return turn.driverId === "builtin" ? "built-in report" : "built-in fallback";
  return "answered";
}

async function runTask(scope: string, task: Task, token: string) {
  // Lazy import avoids initializing all of the chat drivers on scheduler startup.
  const { agentApi, agentStore, checkedScope, identity, supervisor } = await import("../api");
  const request = new Request("https://scheduler.invalid/", { headers: { cookie: SESSION_COOKIE + "=" + token } });
  const claim: { run?: Run } = {};
  // An in-memory request reuses the ordinary session verifier and pins nested
  // Dokploy calls to its principal. No network request is sent to this URL.
  const response = await agentApi(request, async principal => {
    const account = await identity(principal);
    if (!account.actor || !account.active || accountScope(account.actor, account.org) !== scope) forbidden();
    const run = await reserve(scope, task, token);
    if (!run) return new Response(null);
    claim.run = run;
    if (!account.canEdit) forbidden();
    const target = checkedScope(principal, { projectId: task.projectId, environmentId: task.environmentId });
    const settings = await readAgentSettings(agentStore(principal, account), task.projectId, account.canEdit);
    if (!settings.canEdit || toolPermission(settings, "plan_task") === "deny") forbidden();
    if (taskToken(scope) !== token) forbidden();
    const agent = await supervisor(principal, account, "scheduled");
    const { session } = await agent.create(target, task.driverId);
    run.sessionId = session.id;
    if (taskToken(scope) !== token) forbidden();
    const result = await agent.turn(session.id, {
      kind: "ask", tools: true, requestId: run.id, expectedDriverId: task.driverId, settingsRevision: settings.revision,
      prompt: `Scheduled task “${task.title}” for ${time(run.due)}. Begin with the result.\n${task.task}`,
    });
    const turn = result.session.turns.find(turn => turn.requestId === run.id);
    if (turn) run.outcome = outcome(turn);
    return new Response(null);
  });
  const { run } = claim;
  if (!run) {
    if (response.status === 401 || response.status === 403) dropTaskToken(scope, token);
    return;
  }
  if (!response.ok) run.outcome = response.status === 401 || response.status === 403 ? "access denied" : "failed";
  await edit(scope, items => {
    const current = items.find(item => item.id === task.id);
    if (current?.last?.id === run.id) current.last = run;
  });
}

export async function runDueTasks(scope: string): Promise<void> {
  const token = taskToken(scope);
  if (!token) return;
  const tasks = await read(scope);
  for (const task of tasks) {
    if (taskToken(scope) !== token) return;
    if (task.nextAt !== null && task.nextAt <= Date.now()) await runTask(scope, task, token);
  }
}
