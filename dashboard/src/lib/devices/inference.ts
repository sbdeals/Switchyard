import "server-only";
import { setTimeout as delay } from "node:timers/promises";
import type { CompletionPurpose } from "../ai-completion";
import { containsSwitchyardCredential } from "../credential-pattern";
import { ensureInventory } from "./refresh";
import { transaction } from "./ledger";
import { finish, reconcile, submit } from "./scheduler";
import { scopeId, taskSchema } from "./validation";

/** Callers verify their project grant first. Model discovery and dispatch
 * independently require an explicit, live pool grant for the same project. */
export async function deviceModels(organizationId: string, projectId: string): Promise<string[]> {
  if (!scopeId.safeParse(projectId).success) return [];
  await ensureInventory({ organizationId });
  return transaction({ organizationId }, (state, now) => {
    reconcile(state, now);
    if (!state.projectIds.includes(projectId)) return [];
    return [...new Set(state.members.flatMap(({ device }) =>
      device.status === "online" && device.roles.includes("pool") && device.projectIds.includes(projectId)
        ? device.machine.models : []))].sort();
  });
}

export async function runDeviceModel(organizationId: string, projectId: string,
  model: string, prompt: string, signal?: AbortSignal, purpose: CompletionPurpose = "answer"): Promise<string> {
  const task = taskSchema.safeParse({ kind: "ai", model, prompt });
  const unavailable = () => new Error("The selected device pool could not complete this request.");
  if (!scopeId.safeParse(projectId).success || !task.success || signal?.aborted ||
      containsSwitchyardCredential(model) || containsSwitchyardCredential(prompt)) throw unavailable();
  const actor = "workbench";
  const access = { organizationId };
  await ensureInventory(access);
  const id = await transaction(access, (state, now) => {
    if (signal?.aborted) throw unavailable();
    reconcile(state, now);
    return submit(state, now, actor, projectId, task.data, undefined, purpose).id;
  });
  try {
    for (;;) {
      await delay(500, undefined, { signal });
      const result = await transaction(access, (state, now) => {
        reconcile(state, now);
        const work = state.jobs.find(w => w.job.id === id && w.workbench && w.job.projectId === projectId);
        if (!work || work.job.status === "failed" || work.job.status === "cancelled") throw unavailable();
        if (work.job.status !== "done") return;
        state.jobs = state.jobs.filter(w => w !== work);
        return work.job.result;
      });
      if (result !== undefined) return result;
    }
  } catch {
    // Drop the private result and invalidate outstanding leases even if the
    // caller disconnects. An interrupted process is bounded by the AI deadline.
    await transaction(access, (state, now) => {
      const index = state.jobs.findIndex(w => w.job.id === id && w.workbench);
      if (index >= 0) {
        const [work] = state.jobs.splice(index, 1);
        if (work.task) finish(state, work, now, "cancelled", actor);
      }
    }).catch(() => {});
    throw unavailable();
  }
}
