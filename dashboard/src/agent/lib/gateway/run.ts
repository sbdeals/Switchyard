/**
 * The one way in which an assistant does something.
 *
 *   read the input -> work out what would happen -> ask the owner if needed
 *   -> do it -> write it down -> answer, without passwords
 *
 * After the owner's OK, exactly the stored input runs, once, and only if what
 * they saw is still what would happen.
 */
import "server-only";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { hasGrant, type GrantScope } from "../computer/session";
import { finishActivity, reasonOf, recordActivity } from "../core/activity";
import { actAs } from "../core/actor";
import { approvalInput, askOwner, decide, finishApproval, getApproval, waitForAnswer, waitForOutcome, writeDown } from "../core/approvals";
import { asOneAction } from "../core/grouping";
import { newId } from "../core/ids";
import { Refusal } from "../core/route";
import { getSettings } from "../core/settings";
import type { Actor, Approval, Plan, Step } from "../core/types";
import { withSystemSession } from "../dokploy";
import { leftOut, readInput } from "./input";
import { workPermission } from "./keys";
import type { Variable } from "./cover";
import { needsOk } from "./policy";
import { safeForAssistant } from "./redact";
import { findTool, isFor } from "./registry";
import type { Access, PlanWithStamp, Tool, ToolContext, ToolResult } from "./types";

export interface CallOptions {
  actor: Actor;
  access?: Access;
  signal?: AbortSignal;
  /** How long the answer may wait for the owner. After that the AI is told to carry on without. */
  waitMs?: number;
  /** How long `check_request` may wait for them after that. Left out: not at all. */
  checkMs?: number;
  /** Every change of the line the owner sees for this call. */
  onStep?: (step: Step) => void;
  /** Which one of several programs with the same key is asking. */
  session?: string;
  /** The owner only wants an answer, and whoever thinks here easily does what a question speaks of. */
  onlyAsked?: boolean;
}

const WAIT_MS = 10 * 60_000;
/** Several calls can arrive together before the owner sees the first card. */
const desktopQuestions = new Map<string, string>();
/** After their OK, the work itself. Codex ends a call after five minutes, so both together have to stay below that. */
const WORK_MS = 4 * 60_000;
/** The same call more often than this in three minutes is a loop, not a plan. Whoever waits for something may well look a few times. */
const REPEATS = { look: 12, change: 4 };
const REPEAT_WINDOW_MS = 3 * 60_000;

interface Shared {
  /** What the AI gets to read once the owner has answered, for calls that still wait. */
  results: Map<string, ToolResult>;
  waiting: Map<string, number>;
  outcomes: EventEmitter;
  /** When the same call was made. */
  recent: Map<string, number[]>;
}
const g = globalThis as unknown as { __switchyardGateway?: Shared };
const shared = (g.__switchyardGateway ??= {
  results: new Map(), waiting: new Map(), outcomes: new EventEmitter().setMaxListeners(0), recent: new Map(),
});

export interface LateOutcome {
  /** Who started it. Its conversation is the one to tell. */
  actor: Actor;
  /** When that was. */
  since: number;
  /** Null: the owner said no. */
  result: ToolResult | null;
  /** What the owner was asked, if that is what took so long. */
  approval?: Approval;
}

/** Hear about everything that ended after the AI had stopped waiting for it. */
export function onLateOutcome(listener: (outcome: LateOutcome) => void): () => void {
  shared.outcomes.on("late", listener);
  return () => shared.outcomes.off("late", listener);
}

function stampOf(plan: PlanWithStamp): string {
  return createHash("sha256").update(JSON.stringify([plan.title, plan.stamp ?? plan.lines, plan.target?.id])).digest("hex");
}

const problem = (text: string, summary: string): ToolResult => ({ ok: false, text, summary });

const sentence = (error: unknown): string => error instanceof Refusal ? error.message : reasonOf(error);

/** `late`: what comes of work that went on after the answer. */
export interface RunContext extends ToolContext {
  late?: Promise<ToolResult>;
  /** Server-only. Neither value can come from the model's input or an MCP key. */
  desktopTask?: GrantScope;
  approvalId?: string;
}

function contextFor(actor: Actor, signal: AbortSignal, note: (text: string) => void, fields: Record<string, string> = {}): RunContext {
  const since = Date.now();
  const later = (outcome: Promise<ToolResult>) => {
    context.late = outcome
      .catch((error) => problem(sentence(error), sentence(error).split("\n")[0]))
      .then((result) => clean(result, fields));
    void context.late.then((result) => tellLater({ actor, since, result }));
  };
  const context: RunContext = { actor, signal, note, fields, later };
  return context;
}

const tellLater = (outcome: LateOutcome) => { shared.outcomes.emit("late", outcome); };

/** Without a browser behind it: with Switchyard's own rights, in the actor's name. */
const onBehalfOf = <T>(actor: Actor, work: () => Promise<T>): Promise<T> => actAs(actor, () => withSystemSession(work));

async function planOf(tool: Tool, input: Record<string, unknown>, context: ToolContext): Promise<PlanWithStamp> {
  if (!tool.plan) throw new Error(`The tool ${tool.name} changes things but has no plan.`);
  return tool.plan(input, context);
}

/** Do it and write it down, also what comes of it when the answer couldn't wait for that. */
async function writtenDown(entry: Parameters<typeof asOneAction>[0], context: RunContext, work: () => Promise<ToolResult>): Promise<ToolResult> {
  const startedAt = Date.now();
  const words = ({ ok, summary, target }: ToolResult) => ({ title: ok ? summary : entry.title, target, error: ok ? null : summary });
  const { value, id } = await asOneAction(entry, work, (result) => ({ ...words(result), goesOn: context.late !== undefined }));
  void context.late?.then((result) => finishActivity(id, { ...words(result), result: result.ok ? "done" : "failed", ms: Date.now() - startedAt }));
  return value;
}

async function perform(tool: Tool, input: Record<string, unknown>, context: RunContext, plan: PlanWithStamp | null, approvalId: string | null): Promise<ToolResult> {
  const { actor } = context;
  if (approvalId) context.approvalId = approvalId;
  if (!plan || plan.risk === "look") {
    const startedAt = Date.now();
    const result = await tool.run(input, context);
    recordActivity({
      actor, action: `look.${tool.name}`, title: result.summary, target: result.target ?? null,
      result: result.ok ? "done" : "failed", ms: Date.now() - startedAt,
    });
    return result;
  }
  return writtenDown({ actor, action: `assistant.${tool.name}`, title: plan.title, target: plan.target ?? null, approvalId }, context, () => tool.run(input, context));
}

/** The rest of something that was allowed before, once its missing part is here: the code of an app. */
export async function finishWork(
  { actor, tool, title }: { actor: Actor; tool: string; title: string }, work: (context: ToolContext) => Promise<ToolResult>, note: (text: string) => void,
): Promise<ToolResult> {
  const context = contextFor(actor, new AbortController().signal, note);
  try {
    return await clean(await onBehalfOf(actor, () => writtenDown({ actor, action: `assistant.${tool}`, title }, context, () => work(context))));
  } catch (error) {
    return clean(problem(sentence(error), title));
  }
}

const clean = async (result: ToolResult, fields: Record<string, string> = {}): Promise<ToolResult> => {
  const typed = Object.entries(fields).map(([name, value]): Variable => ({ name, value, origin: "secret" }));
  return { ...result, text: await safeForAssistant(result.text, typed), summary: (await safeForAssistant(result.summary, typed)).slice(0, 300) };
};

const callKey = ({ actor, session }: CallOptions, name: string, input: Record<string, unknown>) =>
  createHash("sha256").update(JSON.stringify([actor.kind, actor.keyId, session, actor.conversationId, name, input])).digest("hex");

/** true: this exact call was just made several times. */
function isLooping(key: string, { risk }: Tool): boolean {
  const now = Date.now();
  const isRecent = (at: number) => now - at <= REPEAT_WINDOW_MS;
  for (const [old, times] of shared.recent) if (!times.some(isRecent)) shared.recent.delete(old);
  const times = (shared.recent.get(key) ?? []).filter(isRecent);
  if (times.length >= (risk === "look" ? REPEATS.look : REPEATS.change)) return true;
  shared.recent.set(key, [...times, now]);
  return false;
}

export async function callTool(name: string, raw: unknown, options: CallOptions): Promise<ToolResult> {
  const { actor, access = "work", signal = new AbortController().signal, onStep } = options;
  const step: Step = { id: newId("step"), title: "", state: "running", startedAt: Date.now(), ms: null };
  const show = (change: Partial<Step>) => {
    Object.assign(step, change);
    onStep?.({ ...step });
  };
  let spare = "";
  const end = (result: ToolResult, state?: Step["state"]): ToolResult => {
    show({
      title: result.summary, state: state ?? (result.ok ? "done" : "failed"), ms: Date.now() - step.startedAt, detail: undefined,
      ...(result.target ? { target: result.target } : {}),
    });
    return spare ? { ...result, text: `${result.text}\n${spare}` } : result;
  };

  const tool = await findTool(name, actor.kind);
  if (!tool || !isFor(tool, actor)) return end(problem(`There is no tool called "${name}".`, "Tried something that doesn't exist"));
  if (access === "look" && tool.risk !== "look") {
    return end(problem("The owner only lets you look. Tell them what you would change instead.", `Wasn't allowed to: ${tool.title}`));
  }
  if (options.onlyAsked && tool.risk !== "look") {
    return end(problem(`NOT DONE, because they only asked about it. This is what ${name} does: ${tool.description} Now answer their question in words. If they want it done, they will tell you.`, "Changed nothing: you only asked"), "done");
  }
  spare = leftOut(name, tool.input, raw);
  const read = readInput(tool.input, raw);
  /** Nothing was changed, and that will stand under the answer, whatever the AI says. */
  const turnedDown = (result: ToolResult, wanted: string): ToolResult => {
    if (tool.risk !== "look") Object.assign(step, { undone: wanted });
    return end(result);
  };
  if ("problem" in read) return turnedDown(problem(`${read.problem} Correct it and call ${name} again.`, `Didn't get “${tool.title}” right`), tool.title);
  const { input } = read;
  show({ title: tool.doing(input) });
  const key = callKey(options, name, input);
  if (isLooping(key, tool)) {
    return end(problem("You already did exactly this several times. Stop, and tell the owner what you found and what is missing.", `Stopped repeating: ${step.title}`));
  }

  const context = contextFor(actor, signal, (detail) => show({ detail }));
  context.checkMs = options.checkMs;
  context.isNew = () => { shared.recent.set(key, [Date.now()]); };
  let began = false;
  try {
    const check = actor.kind === "agent" && tool.risk !== "look" ? workPermission(actor.keyId) : undefined;
    const plan = tool.risk === "look" ? null : await onBehalfOf(actor, () => planOf(tool, input, context));
    if (plan) Object.assign(step, { undone: false });
    began = true;
    if (plan?.target) show({ target: plan.target });
    const task = name === "computer_use" && context.desktopTask ? JSON.stringify(context.desktopTask) : undefined;
    const pending = task ? desktopQuestions.get(task) : undefined;
    if (pending) await waitForOutcome(pending, options.waitMs ?? WAIT_MS, signal);
    // Desktop access always starts with a card. Only a live Windows grant for
    // this exact turn can cover another action. Each still goes through the audit.
    const allowed = name === "computer_use"
      ? actor.kind === "assistant" && plan?.target?.id === "noca.computer" && context.desktopTask && hasGrant(context.desktopTask)
      : !plan || !needsOk(getSettings("assistant").care, plan);
    if (plan && signal.aborted) return end(problem("This was stopped before anything was done.", `Stopped: ${plan.title}`));
    if (allowed) {
      return end(await clean(await onBehalfOf(actor, () => {
        check?.();
        return perform(tool, input, context, plan, null);
      })));
    }
    check?.();
    if (pending) return end(problem("The desktop task has no active permission.", "Desktop access was not granted"));
    if (!plan) throw new Refusal("A computer action needs an approval plan.");
    return await afterOk(tool, input, plan, options, show, end, task);
  } catch (error) {
    const text = sentence(error);
    const result = await clean(problem(text, text.split("\n")[0]));
    return began ? end(result) : turnedDown(result, step.title);
  }
}

async function afterOk(
  tool: Tool, input: Record<string, unknown>, plan: PlanWithStamp, { actor, signal, waitMs = WAIT_MS, checkMs }: CallOptions,
  show: (change: Partial<Step>) => void, end: (result: ToolResult, state?: Step["state"]) => ToolResult,
  desktopTask?: string,
): Promise<ToolResult> {
  const approval = askOwner({ actor, tool: tool.name, input, plan: { ...plan, stamp: undefined } as Plan, stamp: stampOf(plan) });
  show({ title: plan.title, state: "waiting", approvalId: approval.id });
  shared.waiting.set(approval.id, (shared.waiting.get(approval.id) ?? 0) + 1);
  let outcome: Approval | null;
  if (desktopTask) desktopQuestions.set(desktopTask, approval.id);
  try {
    outcome = await waitForAnswer(approval.id, waitMs, signal);
    if (outcome?.status === "approved") {
      show({ state: "running" });
      outcome = await waitForOutcome(approval.id, WORK_MS, signal);
    }
  } finally {
    if (desktopTask) desktopQuestions.delete(desktopTask);
    const left = shared.waiting.get(approval.id)! - 1;
    if (left > 0) shared.waiting.set(approval.id, left);
    else shared.waiting.delete(approval.id);
  }
  if (!outcome) return wordsFor(getApproval(approval.id)!, checkMs);
  return end(wordsFor(outcome), ["refused", "expired"].includes(outcome.status) ? "refused" : undefined);
}

/** What the AI reads about a question, however far it is. `checkMs`: it can wait for the end with a call of its own. */
function wordsFor({ id, status, tool, plan, actor, result }: Approval, checkMs = 0): ToolResult {
  if (status === "waiting" || status === "approved") {
    // Only a conversation in Switchyard is told by itself how it ended.
    const next = actor.kind !== "agent" ? " and stop here. You will hear how it ends."
      : checkMs ? `, then call check_request with id ${id}: it waits until this is over.` : ` and stop here. Later, check_request with id ${id} says how it ended.`;
    const now = status === "waiting" ? "This waits for the owner's OK in Switchyard" : "The owner said OK and it is being done now, but it isn't finished";
    return { ok: true, summary: plan.title, text: `NOT DONE YET. ${now}: ${plan.title}. Tell them so in one sentence${next} Don't call ${tool} again for this.` };
  }
  if (status === "refused") return problem("NOT DONE. The owner said no. Don't try to reach the same thing another way. Ask what they would like instead.", `You said no: ${plan.title}`);
  if (status === "expired") return problem(`NOT DONE. ${result ?? "Nobody answered in time. Mention it and go on."}`, `Not done: ${plan.title}`);
  const kept = shared.results.get(id);
  if (kept) return kept;
  return status === "done" ? { ok: true, text: `DONE. ${result ?? plan.title}`, summary: result ?? plan.title } : problem(result ?? "It didn't work.", result ?? plan.title);
}

/** How a question ended, for the one who asked it. Null: this one never asked it. */
export async function outcomeOf(id: string, { actor: { kind, keyId, conversationId }, signal, checkMs = 0 }: Pick<ToolContext, "actor" | "signal" | "checkMs">): Promise<ToolResult | null> {
  const approval = getApproval(id);
  if (approval?.actor.kind !== kind || approval.actor.keyId !== keyId) return null;
  if (kind === "assistant" && (!conversationId || approval.actor.conversationId !== conversationId)) return null;
  if (kind === "agent" && !keyId) return null;
  return wordsFor(await waitForOutcome(id, checkMs, signal) ?? getApproval(id)!);
}

/** The owner's answer to a question. Returns at once; what came of it arrives as a live event. */
export function answerApproval(id: string, answer: "approved" | "refused", by: string, fields: Record<string, string> = {}): Approval {
  const approval = getApproval(id);
  if (!approval) throw new Refusal("This question doesn't exist anymore.", 404);
  if (answer === "approved") {
    for (const field of approval.plan.fields ?? []) {
      if (!fields[field.key]?.trim()) throw new Refusal(`${field.label} is still empty.`);
    }
  }
  if (!decide(id, answer, by)) throw new Refusal("This was already answered, or it is too old. Ask again if you still want it.", 409);
  if (answer === "refused") {
    writeDown(approval, { result: "refused", detail: `${by} said no.` });
    announce(id, null);
  } else {
    void carryOut(approval, fields);
  }
  return getApproval(id)!;
}

async function carryOut(approval: Approval, fields: Record<string, string>): Promise<void> {
  const { id, actor } = approval;
  const only = Object.fromEntries((approval.plan.fields ?? []).map(({ key }) => [key, fields[key]]));
  let result: ToolResult;
  let begun = false;
  try {
    const check = actor.kind === "agent" ? workPermission(actor.keyId) : undefined;
    const tool = await findTool(approval.tool, actor.kind);
    if (!tool || !isFor(tool, actor)) throw new Refusal("Switchyard can't do this anymore.");
    const { input, stamp } = approvalInput(id);
    const context = contextFor(actor, new AbortController().signal, () => {}, only);
    result = await onBehalfOf(actor, async () => {
      const plan = await planOf(tool, input, context);
      check?.();
      if (stampOf(plan) !== stamp) {
        throw new Refusal("Something changed since you were asked, so this wasn't done. Look again and ask again if it is still needed.");
      }
      begun = true;
      return perform(tool, input, context, plan, id);
    });
  } catch (error) {
    const text = sentence(error);
    result = problem(text, text.split("\n")[0]);
  }
  result = await clean(result, only);
  if (!begun) writeDown(approval, { result: "failed", error: result.summary });
  shared.results.set(id, result);
  setTimeout(() => shared.results.delete(id), 60 * 60_000).unref();
  announce(id, result);
}

/** Tell the waiting call, or whoever looks after the conversation. */
function announce(id: string, result: ToolResult | null): void {
  const waited = shared.waiting.has(id);
  if (result) finishApproval(id, result.ok ? "done" : "failed", result.summary);
  const approval = getApproval(id)!;
  if (!waited) tellLater({ actor: approval.actor, since: approval.createdAt, approval, result });
}
