import type { Action, Engine, MountServiceType, Service } from "./dokploy";
import { redactErrorMessage } from "./error-redaction";

export type BulkAction = "redeploy" | "restart" | "stop" | "start";
export type BulkProgress = {
  /** "left": as it was, because the owner was asked about this one and said no. */
  status: "queued" | "running" | "ok" | "failed" | "left";
  message: string;
};
export type BulkActionResult = { ok: true } | { ok: false; error: string };

export const BULK_ACTION_LABELS: Record<BulkAction, string> = {
  redeploy: "Redeploy",
  restart: "Restart",
  stop: "Stop",
  start: "Start",
};

export function requiresStopConfirmation(action: BulkAction, count: number): boolean {
  return action === "stop" && count > 3;
}

export function canConfirmBulkAction(action: BulkAction, count: number, text: string): boolean {
  return count > 0 && (!requiresStopConfirmation(action, count) || text === "stop");
}

type LifecycleHandlers = {
  database: (engine: Engine, id: string, action: Action) => Promise<BulkActionResult>;
  application: (id: string, action: Action) => Promise<BulkActionResult>;
  compose: (id: string, action: Action) => Promise<BulkActionResult>;
  restart: (type: MountServiceType, id: string) => Promise<BulkActionResult>;
};

/** Dispatch through the same ownership-checked server actions as each service. */
export async function runServiceAction(
  service: Service,
  action: BulkAction,
  handlers: LifecycleHandlers
): Promise<BulkActionResult> {
  if (action === "restart") return handlers.restart(service.kind === "database" ? service.engine : service.kind, service.id);
  const lifecycle = action === "redeploy" ? "deploy" : action;
  if (service.kind === "database") return handlers.database(service.engine, service.id, lifecycle);
  if (service.kind === "compose") return handlers.compose(service.id, lifecycle);
  return handlers.application(service.id, lifecycle);
}

/** Two services run at a time; each result and snapshot retains input order. */
export async function runBulkAction<T>(
  items: readonly T[],
  execute: (item: T) => Promise<BulkActionResult>,
  onProgress: (progress: BulkProgress[]) => void
): Promise<BulkProgress[]> {
  const progress: BulkProgress[] = items.map(() => ({ status: "queued", message: "Waiting" }));
  const snapshot = () => progress.map((entry) => ({ ...entry }));
  const publish = () => onProgress(snapshot());
  let nextIndex = 0;
  publish();

  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      progress[index] = { status: "running", message: "Running" };
      publish();
      try {
        const result = await execute(items[index]);
        progress[index] = result.ok
          ? { status: "ok", message: "Completed" }
          : result.error ? { status: "failed", message: redactErrorMessage(result.error, "Service action failed") } : { status: "left", message: "" };
      } catch (error) {
        progress[index] = {
          status: "failed",
          message: redactErrorMessage(error, "Service action failed"),
        };
      }
      publish();
    }
  }

  await Promise.all(Array.from({ length: Math.min(2, items.length) }, () => worker()));
  return snapshot();
}

/** What a question about several of them says they are. */
export function whatTheyAre(services: readonly Pick<Service, "kind">[]): string {
  const databases = services.filter(({ kind }) => kind === "database").length;
  return databases === 0 ? "apps" : databases === services.length ? "databases" : "apps and databases";
}
