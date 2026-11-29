export type ServiceLifecycleAction =
  | "deploy"
  | "redeploy"
  | "stop"
  | "start"
  | "restart"
  | "rollback"
  | "delete";

export type ServiceLifecycleEvent = {
  serviceId: string;
  action: ServiceLifecycleAction;
  phase: "start" | "success" | "error";
  requestId: number;
};

const listeners = new Set<(event: ServiceLifecycleEvent) => void>();
let nextRequestId = 0;

/** Shared client boundary for drawer, card and bulk lifecycle requests. */
export function subscribeServiceLifecycle(
  listener: (event: ServiceLifecycleEvent) => void,
): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function publish(event: ServiceLifecycleEvent): void {
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      // A status observer must never prevent the requested action or change its result.
    }
  }
}

/** Keep failures and auth recovery intact while notifying the shared status store. */
export async function runServiceLifecycle<Result extends { ok: boolean }>(
  serviceId: string,
  action: ServiceLifecycleAction,
  request: () => Promise<Result>,
): Promise<Result> {
  const event = { serviceId, action, requestId: ++nextRequestId };
  publish({ ...event, phase: "start" });
  try {
    const result = await request();
    publish({ ...event, phase: result.ok ? "success" : "error" });
    return result;
  } catch (error) {
    publish({ ...event, phase: "error" });
    throw error;
  }
}
