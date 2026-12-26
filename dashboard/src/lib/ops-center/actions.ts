import "server-only";
import {
  applicationAction, applyDeployOptions, composeAction, databaseAction,
  requireServiceOwnership, rollbackToDeployment, type Service,
} from "@/lib/dokploy";
import { updateState } from "@/lib/platform/state";
import type { OpsAction, PlaybookOption } from "./model";

export class OpsInputError extends Error {}
export class OpsAccessError extends Error {}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && !!value && Object.getPrototypeOf(value) === Object.prototype;
}

function exactKeys(value: Record<string, unknown>, ...keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

export function parseOpsAction(input: unknown): OpsAction {
  if (!record(input)) throw new OpsInputError("Choose a valid action.");
  if (input.action === "budgets" && exactKeys(input, "action", "budgets") && record(input.budgets)
    && exactKeys(input.budgets, "uptimePct", "latencyMs", "errorPct")) {
    const { uptimePct, latencyMs, errorPct } = input.budgets;
    if (typeof uptimePct !== "number" || !(uptimePct > 0 && uptimePct <= 100)) {
      throw new OpsInputError("Enter an uptime goal above 0 and up to 100 percent.");
    }
    if (typeof latencyMs !== "number" || !Number.isInteger(latencyMs) || latencyMs < 1 || latencyMs > 60_000) {
      throw new OpsInputError("Enter a whole number from 1 to 60,000 milliseconds.");
    }
    if (typeof errorPct !== "number" || !(errorPct >= 0 && errorPct <= 100)) {
      throw new OpsInputError("Enter an error limit from 0 to 100 percent.");
    }
    return { action: "budgets", budgets: { uptimePct, latencyMs, errorPct } };
  }
  if (input.action === "acknowledge" && exactKeys(input, "action", "alertId")
    && typeof input.alertId === "string" && /^[a-zA-Z0-9_.:+-]{1,256}$/.test(input.alertId)) {
    return { action: "acknowledge", alertId: input.alertId };
  }
  if (input.action === "playbook") {
    const { serviceId, playbook, dryRun } = input;
    if (typeof serviceId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(serviceId)
      || (playbook !== "restart" && playbook !== "flush-cache" && playbook !== "rollback" && playbook !== "memory")
      || typeof dryRun !== "boolean") {
      throw new OpsInputError("Choose a valid service and action.");
    }
    if (dryRun && exactKeys(input, "action", "serviceId", "playbook", "dryRun")) {
      return { action: "playbook", serviceId, playbook, dryRun };
    }
    if (!dryRun && input.confirmed === true && exactKeys(input, "action", "serviceId", "playbook", "dryRun", "confirmed")) {
      return { action: "playbook", serviceId, playbook, dryRun, confirmed: true };
    }
    throw new OpsInputError("Review and confirm the action first.");
  }
  throw new OpsInputError("Choose a valid action.");
}

function memoryAdvice(service: Service): string {
  const mb = Number(service.memoryLimit) / 1024 ** 2;
  if (!Number.isFinite(mb) || mb <= 0) {
    return "There is no known memory limit. Check free memory on the server before setting a limit. No settings change.";
  }
  const target = Math.ceil(mb * 1.25 / 64) * 64;
  return `If memory stays nearly full, consider raising the limit from ${Math.ceil(mb)} to ${target} MB after checking free space on the server. No settings change.`;
}

interface Plan {
  option: PlaybookOption;
  run: () => Promise<string>;
}

/** Only return the descriptive option to the client. All targets and commands
 * come from this request's managed service, never from a submitted plan. */
export function plansFor(service: Service): Plan[] {
  const advice = memoryAdvice(service);
  const plans: Plan[] = [{
    option: { id: "memory", label: "Review memory", description: advice },
    run: async () => advice,
  }];
  const deployments = (service.deployments ?? [])
    .map(({ createdAt, status, rollbackId }) => ({ at: Date.parse(createdAt), status, rollbackId }))
    .sort((a, b) => b.at - a.at);
  const latest = deployments[0];
  // A missing timestamp or a tie cannot establish that an active deploy is stale.
  if (deployments.some(row => !Number.isFinite(row.at) ||
    (row.at === latest.at && (row.status === "queued" || row.status === "running")))
    || (service.kind !== "database" && service.status === "running" && !latest)) return plans;
  const canRun = service.status !== "idle" && service.replicas !== 0 &&
    service.runtime?.desired !== 0 && service.runtime?.health !== "checking";
  if (canRun) {
    plans.push({
      option: {
        id: "restart", label: "Restart service",
        description: "Stop and start this service. Customers may briefly lose access. Check that it comes back online.",
      },
      run: async () => {
        for (const action of ["stop", "start"] as const) {
          if (service.kind === "application") await applicationAction(service.id, action);
          else if (service.kind === "compose") await composeAction(service.id, action);
          else await databaseAction(service.engine, service.id, action);
        }
        return "Restart requested. Check that the service comes back online.";
      },
    });
  }
  if (service.kind === "application") {
    if (service.sourceType && service.sourceType !== "docker" && !service.cleanCache) {
      plans.push({
        option: {
          id: "flush-cache", label: "Skip the build cache",
          description: "Use a clean build on every future deployment until you turn this off in Build settings. No deployment starts now.",
        },
        run: async () => {
          await applyDeployOptions(service.id, { kind: "clean-cache", enabled: true });
          return "Future builds will skip the cache until you turn this off in Build settings.";
        },
      });
    }
    // Never trust a rollback ID from the browser. Ignore the newest deployment
    // and any failed or unsnapshotted releases when choosing a recovery point.
    const previous = deployments.find(release =>
      release.at < latest.at && release.status === "done" && release.rollbackId);
    const snapshot = previous?.rollbackId;
    if (canRun && previous && typeof snapshot === "string" && /^[\w-]{1,128}$/.test(snapshot) &&
      deployments.filter(row => row.at === previous.at).length === 1 &&
      deployments.filter(row => row.rollbackId === snapshot).length === 1) plans.push({
      option: {
        id: "rollback", label: "Restore previous version",
        description: "Restore the last successful saved version before the latest update. Database changes will stay in place.",
      },
      run: async () => {
        await rollbackToDeployment(snapshot);
        return "Restore requested. Check the site before making another change.";
      },
    });
  }
  return plans;
}

export async function runOwnedPlan(service: Service, plan: Plan, operationId: string): Promise<string> {
  await requireServiceOwnership(service.kind === "database" ? service.engine : service.kind, service.id, {
    projectId: service.projectId, environmentId: service.environmentId,
  });
  if (plan.option.id === "memory") return plan.run();
  // The audit trail is private to each administrator. Reserve the actual
  // service across administrators without retaining any account information.
  const lease = () => ({ id: "", until: 0 });
  await updateState("ops-recovery", service.id, lease, state => {
    if (state.until > Date.now()) throw new OpsInputError("A recovery action is already in progress for this service.");
    state.id = operationId;
    state.until = Date.now() + 300_000;
  });
  try {
    return await plan.run();
  } finally {
    await updateState("ops-recovery", service.id, lease, state => {
      if (state.id === operationId) Object.assign(state, lease());
    });
  }
}
