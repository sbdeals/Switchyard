import "server-only";
import { scanDeploymentWebhooks } from "../deployment-webhooks";
import { RECOVERY_NAMESPACE, runDueBackups } from "../dr-backups";
import { backupAdapter } from "../dr-backups/adapter";
import { HEALTH_CHECK_NAMESPACE, runDueHealthChecks } from "../health-checks-server";
import { runDueWorkflows, WORKFLOW_NAMESPACE } from "../workflows";
import { listScopes } from "./state";

const runtime = globalThis as typeof globalThis & { __switchyardSchedules?: NodeJS.Timeout };

/** Each queue has two independent slots. A slow export must not stall the
 * minute-to-minute work of another account. Cross-replica reservations live
 * in the corresponding domain transaction, outside the timer process. */
function queue(namespace: string, work: (scope: string) => Promise<unknown>) {
  const running = new Set<string>();
  const pending = new Set<string>();
  let scanning = false;

  function drain() {
    for (const scope of pending) {
      if (running.size === 2) break;
      pending.delete(scope);
      running.add(scope);
      void work(scope).catch(() => {
        // Never log identifiers, keys, storage paths or adapter errors.
        console.warn("[schedules] Could not process one account.");
      }).finally(() => {
        running.delete(scope);
        drain();
      });
    }
  }
  return async function scan() {
    if (scanning || running.size === 2) return;
    scanning = true;
    try {
      for (const scope of await listScopes(namespace)) {
        if (!running.has(scope)) pending.add(scope);
      }
      drain();
    } catch {
      console.warn("[schedules] Could not read schedules.");
    } finally {
      scanning = false;
    }
  };
}

export function startSchedules() {
  if (runtime.__switchyardSchedules) return;
  const workflows = queue(WORKFLOW_NAMESPACE, runDueWorkflows);
  const backups = queue(RECOVERY_NAMESPACE, scope => runDueBackups(scope, backupAdapter));
  const healthChecks = queue(HEALTH_CHECK_NAMESPACE, runDueHealthChecks);
  let pollingDeployments = false;
  function run() {
    void workflows();
    void backups();
    void healthChecks();
    if (!pollingDeployments) {
      pollingDeployments = true;
      void scanDeploymentWebhooks().catch(() => {
        console.warn("[schedules] Could not check deployment outcomes.");
      }).finally(() => { pollingDeployments = false; });
    }
  }
  runtime.__switchyardSchedules = setInterval(run, 15_000);
  runtime.__switchyardSchedules.unref?.();
  run();
}
