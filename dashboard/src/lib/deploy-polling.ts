import { newestDeployment } from "./deployment-commit";

interface PollingService {
  id?: string;
  projectId: string;
  status?: string;
  pendingAction?: string;
  deployments?: readonly { status: string; createdAt?: string }[];
}

/** Old running rows must not keep a completed service polling forever. */
export function serviceNeedsFastRefresh(service: PollingService): boolean {
  if (service.pendingAction) return true;
  const latest = newestDeployment((service.deployments ?? []).map((row) => ({ ...row, createdAt: row.createdAt ?? "" })));
  return latest ? latest.status === "running" || latest.status === "queued" : service.status === "running";
}

/** A single visible workspace loop: fast while changing, slow when settled. */
export function pollingInterval({ hidden, services, projectId, failures, attempts = 0 }: {
  hidden: boolean;
  services: readonly PollingService[];
  projectId: string | null;
  failures: number;
  attempts?: number;
}): number | null {
  if (hidden) return null;
  const active = services.some((service) =>
    (projectId === null || service.projectId === projectId) && serviceNeedsFastRefresh(service));
  return pollingDelay(active, failures, attempts);
}

export function pollingDelay(active: boolean, failures: number, attempts = 0): number {
  const bounded = (value: number) => Number.isNaN(value) ? 0 : Math.min(8, Math.max(0, Math.floor(value)));
  return active
    ? Math.min(10_000, 2500 * 2 ** Math.max(bounded(failures), Math.floor(bounded(attempts) / 3)))
    : Math.min(60_000, 20_000 * 2 ** bounded(failures));
}
