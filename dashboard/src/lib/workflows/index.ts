import "server-only";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { nextRun } from "@/lib/platform/cron";
import { readState, updateState } from "@/lib/platform/state";
import { execute, startRun } from "./engine";
import { matchesEmail, parseSecret, validateWorkflow, WorkflowError } from "./model";
import type { Step, Trigger, Workflow, WorkflowRun } from "./types";

export { dryRun } from "./engine";
export { validateWorkflow, WorkflowError } from "./model";
export type * from "./types";

export const WORKFLOW_NAMESPACE = "workflows";
const WINDOW_SECONDS = 300;

interface Entry {
  workflow: Workflow;
  secret: string | null;
  receipts: { signature: string; expires: number }[];
  runs: WorkflowRun[];
}

const empty = (): Entry[] => [];
const read = (scope: string) => readState(WORKFLOW_NAMESPACE, scope, empty);
function edit<R>(scope: string, apply: (items: Entry[]) => R) {
  return updateState(WORKFLOW_NAMESPACE, scope, empty, apply);
}

function find(items: Entry[], id: string) {
  const item = items.find(item => item.workflow.id === id);
  if (!item) throw new WorkflowError("Workflow not found.", 404);
  return item;
}

// Destination paths can contain tokens. Never send them, prompts or message
// bodies back to the browser, including those nested in unselected branches.
function safeStep(step: Step): Step {
  switch (step.type) {
    case "condition": return { ...step, then: step.then.map(safeStep), else: step.else.map(safeStep) };
    case "http": return { ...step, url: "" };
    case "notification": return { ...step, url: "", message: "" };
    case "ai": return { ...step, prompt: "" };
    case "internal": return step;
  }
}

function visible({ workflow, secret }: Entry): Workflow {
  const result = { ...workflow, steps: workflow.steps.map(safeStep) };
  if (secret && JSON.stringify(result).includes(secret)) {
    throw new WorkflowError("Keep signing keys out of workflow labels and rules.");
  }
  return result;
}

function scheduled(trigger: Trigger, paused: boolean) {
  return trigger.type === "cron" && !paused ? nextRun(trigger.expression, new Date()).toISOString() : null;
}

export function generateWebhookSecret() {
  return randomBytes(32).toString("base64url");
}

export async function listWorkflows(scope: string) {
  return (await read(scope)).map(visible);
}

export async function getWorkflow(scope: string, id: string) {
  return visible(find(await read(scope), id));
}

export async function saveWorkflow(scope: string, input: unknown, id?: string) {
  const { name, trigger, steps, webhookSecret } = validateWorkflow(input);
  return edit(scope, items => {
    const prev = id === undefined ? undefined : find(items, id);
    if (!prev && items.length >= 40) throw new WorkflowError("The workflow limit has been reached.", 409);
    // A run holds its step list in memory. Do not silently leave old destinations
    // active after replacing the workflow a user sees in the studio.
    if (prev) ensureIdle(prev);
    // Never grant the previous sender authority over a different trigger by default.
    const retained = prev?.workflow.trigger.type === trigger.type ? prev.secret : null;
    const secret = trigger.type === "cron" ? null : webhookSecret ?? retained ?? generateWebhookSecret();
    const paused = prev?.workflow.paused ?? false;
    const entry: Entry = {
      workflow: {
        id: id ?? randomUUID(), name, trigger, steps, paused,
        nextRun: scheduled(trigger, paused), updatedAt: new Date().toISOString(),
        keyVersion: (prev?.workflow.keyVersion ?? 0) + Number(Boolean(secret && secret !== prev?.secret)),
      },
      secret, receipts: prev?.receipts ?? [], runs: prev?.runs ?? [],
    };
    if (prev) items[items.indexOf(prev)] = entry;
    else items.push(entry);
    return visible(entry);
  });
}

export async function deleteWorkflow(scope: string, id: string) {
  return edit(scope, items => {
    const entry = find(items, id);
    items.splice(items.indexOf(entry), 1);
  });
}

export async function setPaused(scope: string, id: string, paused: boolean) {
  return edit(scope, items => {
    const entry = find(items, id);
    entry.workflow.paused = paused;
    entry.workflow.updatedAt = new Date().toISOString();
    entry.workflow.nextRun = scheduled(entry.workflow.trigger, paused);
    return visible(entry);
  });
}

export async function rotateWebhook(scope: string, id: string, secret?: string) {
  const replacement = secret === undefined ? generateWebhookSecret() : parseSecret(secret);
  return edit(scope, items => {
    const entry = find(items, id);
    if (!entry.secret) throw new WorkflowError("Choose a webhook or email trigger first.", 409);
    if (replacement === entry.secret) throw new WorkflowError("Choose a different signing key.", 409);
    entry.secret = replacement;
    entry.workflow.keyVersion++;
    entry.workflow.updatedAt = new Date().toISOString();
    return visible(entry);
  });
}

function expireInterruptedRuns(entry: Entry) {
  for (const run of entry.runs) {
    const elapsed = Date.now() - Date.parse(run.startedAt);
    if (run.status !== "running" || elapsed <= 120000) continue;
    run.status = "failed";
    run.durationMs = elapsed;
    for (const step of run.steps) {
      if (step.status === "running") {
        step.status = "failed";
        step.detail = "Execution interrupted.";
      }
    }
  }
}

export async function runHistory(scope: string, id: string) {
  const entry = find(await read(scope), id);
  expireInterruptedRuns(entry);
  return entry.runs;
}

function ensureIdle(entry: Entry) {
  expireInterruptedRuns(entry);
  if (entry.runs.some(run => run.status === "running")) throw new WorkflowError("Workflow is already running.", 409);
}

// Reserve before performing I/O. Recording the signature or advancing the
// schedule happens in this same transaction, even with multiple workers.
function reserve(entry: Entry, dryRun: boolean) {
  if (entry.workflow.paused && !dryRun) throw new WorkflowError("This workflow is paused.", 409);
  ensureIdle(entry);
  const run = startRun(entry.workflow.id, dryRun);
  entry.runs.unshift(run);
  entry.runs.length = Math.min(entry.runs.length, 20);
  return { run, steps: entry.workflow.steps };
}

function start(scope: string, { run, steps }: ReturnType<typeof reserve>, payload: unknown) {
  return execute(run, steps, payload, () => edit(scope, items => {
    const { workflow, runs } = find(items, run.workflowId);
    const index = runs.findIndex(current => current.id === run.id && current.status === "running");
    if (index < 0) throw new WorkflowError("Run interrupted.", 409);
    runs[index] = run;
    return !workflow.paused || run.dryRun;
  }));
}

export async function runWorkflow(scope: string, id: string, payload?: unknown, dryRun = false) {
  const job = await edit(scope, items => reserve(find(items, id), dryRun));
  return start(scope, job, payload);
}

function denied(): never {
  throw new WorkflowError("Webhook authentication failed.", 401);
}

function deliveryTime(timestamp: string) {
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(Number(timestamp) - now) > WINDOW_SECONDS) denied();
  return now;
}

/** Send a Unix timestamp in seconds and sha256=<lowercase hex> over the exact
 * UTF-8 string timestamp.scope.workflowId.rawBody. Bind both identities so even
 * a sender sharing one key across destinations cannot replay between them. */
export async function receiveWebhook(
  scope: string, id: string, rawBody: string, timestamp: string, signature: string,
) {
  if (!/^\d{10}$/.test(timestamp) || !/^sha256=[a-f0-9]{64}$/.test(signature)
    || Buffer.byteLength(rawBody) > 65536) denied();
  // Reject stale or unauthenticated requests without opening a write transaction.
  // Verify again after locking in case the key changed while we were waiting.
  deliveryTime(timestamp);
  function authenticate(items: Entry[]) {
    const entry = items.find(item => item.workflow.id === id);
    if (!entry?.secret) denied();
    const digest = createHmac("sha256", entry.secret).update(`${timestamp}.${scope}.${id}.${rawBody}`).digest();
    if (!timingSafeEqual(digest, Buffer.from(signature.slice(7), "hex"))) denied();
    return entry;
  }
  authenticate(await read(scope));
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody, (key, value) => {
      if (key === "__proto__" || key === "prototype" || key === "constructor") denied();
      return value;
    });
  } catch {
    throw new WorkflowError("Expected a JSON delivery.");
  }
  const job = await edit(scope, items => {
    const now = deliveryTime(timestamp);
    const entry = authenticate(items);
    entry.receipts = entry.receipts.filter(item => item.expires >= now);
    if (entry.receipts.some(receipt => receipt.signature === signature)) denied();
    if (entry.receipts.length >= 512) throw new WorkflowError("Too many deliveries.", 429);
    const trigger = entry.workflow.trigger;
    if (trigger.type === "email" && !matchesEmail(trigger, payload)) denied();
    entry.receipts.push({ signature, expires: Number(timestamp) + WINDOW_SECONDS });
    return reserve(entry, false);
  });
  return start(scope, job, payload);
}

export async function runDueWorkflows(scope: string) {
  const completed: WorkflowRun[] = [];
  const due = ({ nextRun }: Workflow) => nextRun && Date.parse(nextRun) <= Date.now();
  for (const { workflow } of await read(scope)) {
    if (!due(workflow)) continue;
    const job = await edit(scope, items => {
      const entry = items.find(item => item.workflow.id === workflow.id);
      if (!entry || entry.workflow.paused || !due(entry.workflow)) return;
      expireInterruptedRuns(entry);
      if (entry.runs.some(run => run.status === "running")) return;
      entry.workflow.nextRun = scheduled(entry.workflow.trigger, false);
      return reserve(entry, false);
    });
    if (job) completed.push(await start(scope, job, {}));
  }
  return completed;
}
