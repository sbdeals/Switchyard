import "server-only";
import { randomUUID } from "node:crypto";
import { publicRequest } from "@/lib/platform/network";
import { infer } from "./ai";
import { promptField, protectedField, validateWorkflow } from "./model";
import type { Step, StepTrace, WorkflowRun } from "./types";

export function startRun(workflowId: string, dryRun: boolean): WorkflowRun {
  return {
    id: randomUUID(), workflowId, dryRun, status: "running",
    startedAt: new Date().toISOString(), durationMs: 0, steps: [], payload: "[redacted]",
  };
}

// Keep values in memory only. Template substitution never traverses objects,
// invokes methods or inserts values into URLs. Outgoing messages are static.
function valuesFor(payload: unknown) {
  const values = new Map<string, string>();
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    for (const [key, value] of Object.entries(payload)) {
      // Previously saved workflows may predate the current field restrictions.
      if (protectedField(key)) continue;
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        values.set(key, String(value).slice(0, 2048));
      }
    }
  }
  return values;
}

export async function execute(
  run: WorkflowRun, steps: Step[], payload: unknown, checkpoint?: () => Promise<boolean>,
): Promise<WorkflowRun> {
  const values = valuesFor(payload);
  const started = Date.now();
  let failed = false;
  let localOnly = false;

  async function perform(step: Exclude<Step, { type: "condition" }>): Promise<string> {
    switch (step.type) {
      case "internal": {
        const value = values.get(step.field);
        if (step.action === "require-field" && !value) throw new Error();
        if (step.action === "record") values.set("recorded", value ?? "");
        return step.action === "record" ? "Recorded a field." : "Required field present.";
      }
      case "ai": {
        const prompt = step.prompt.replace(promptField,
          (_, key: string) => values.get(key) ?? "");
        if (prompt.length > 16384) throw new Error();
        // Later templates can include earlier results, including fields copied
        // with "record". Keep the rest of the run local after a private step.
        localOnly ||= step.localOnly;
        const output = await infer({ ...step, localOnly }, prompt);
        for (const [key, value] of Object.entries(output)) values.set(key, String(value));
        return "Validated structured output.";
      }
      case "notification":
      case "http": {
        const { status } = await publicRequest(step.url, step.type === "notification"
          ? { method: "POST", body: JSON.stringify({ message: step.message }) }
          : { method: step.method });
        if (status < 200 || status >= 300) throw new Error();
        values.set("httpStatus", String(status));
        return `HTTP ${status}`;
      }
    }
  }

  async function visit(list: Step[], prefix: string, selected: boolean) {
    for (const [index, step] of list.entries()) {
      const path = prefix + (index + 1);
      const trace: StepTrace = { type: step.type, path, status: "running", durationMs: 0, detail: "" };
      run.steps.push(trace);
      const active = selected && !failed;
      const match = step.type === "condition" && values.get(step.field) === step.equals;
      if (active && checkpoint && !await checkpoint()) {
        failed = true;
        trace.status = "skipped";
        trace.detail = "Workflow paused.";
      } else if (active) {
        const start = Date.now();
        try {
          if (start - started > 60000) throw new Error();
          if (step.type === "condition") trace.detail = match ? "Matched." : "No match.";
          else if (run.dryRun && step.type !== "internal") trace.detail = "Simulated without sending data.";
          else trace.detail = await perform(step);
          trace.status = run.dryRun ? "simulated" : "succeeded";
        } catch {
          failed = true;
          trace.status = "failed";
          trace.detail = step.type === "ai" ? "Check the AI adapter and output schema." : "Step failed.";
        }
        trace.durationMs = Date.now() - start;
      } else {
        trace.status = "skipped";
        trace.detail = failed ? "Stopped after a failure." : "Other branch selected.";
      }
      if (step.type === "condition") {
        await visit(step.then, path + ".then.", active && match);
        await visit(step.else, path + ".else.", active && !match);
      }
    }
  }

  await visit(steps, "", true);
  run.status = failed ? "failed" : "succeeded";
  run.durationMs = Date.now() - started;
  await checkpoint?.();
  return run;
}

export async function dryRun(input: unknown, payload?: unknown) {
  return execute(startRun("draft", true), validateWorkflow(input).steps, payload);
}
