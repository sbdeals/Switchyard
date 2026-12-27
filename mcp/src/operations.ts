import type { ContainerInspectInfo } from "dockerode";
import { ToolError } from "./errors.js";
import { candidates, isRunning, verified, type RuntimeTarget } from "./runtime.js";

const MAX_DIAGNOSTICS = 16;
const MAX_RESTARTS = 8;
const restarting = new Set<string>();
class RestartRefusal extends ToolError {}

// Docker requests honor abortSignal. Bound the whole sequence as well,
// including time spent rechecking Dokploy permissions between writes.
async function bounded<T>(ms: number, run: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms).unref();
  try {
    return await Promise.race([
      run(controller.signal),
      new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new Error("Timeout")))),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const states = new Set(["created", "running", "paused", "restarting", "removing", "exited", "dead"]);
const healthStates = new Set(["starting", "healthy", "unhealthy", "none"]);

// Inspect also returns credentials, labels, mount paths and arbitrary health
// probe output. Only fixed enums, booleans and integer counts may leave here.
function describe({ State, RestartCount }: ContainerInspectInfo) {
  const health = State.Health?.Status;
  return {
    state: states.has(State.Status) && (State.Status !== "running" || isRunning(State)) ? State.Status : "unknown",
    health: State.Health == null ? "none" : health && healthStates.has(health) ? health : "unknown",
    exitCode: (State.Status === "exited" || State.Status === "dead") && Number.isSafeInteger(State.ExitCode)
      ? State.ExitCode : null,
    restarts: Number.isSafeInteger(RestartCount) && RestartCount >= 0 ? RestartCount : null,
    oomKilled: typeof State.OOMKilled === "boolean" ? State.OOMKilled : null,
  };
}

export async function readDiagnostics(target: RuntimeTarget) {
  try {
    return await bounded(15_000, async (signal) => {
      const rows = await candidates(target, true, signal);
      const containers = [];
      for (const row of rows.slice(0, MAX_DIAGNOSTICS)) {
        containers.push(describe((await verified(target, row, signal)).info));
      }
      return { containers, truncated: rows.length > MAX_DIAGNOSTICS };
    });
  } catch {
    throw new ToolError("Cannot verify local Docker diagnostics for this service.");
  }
}

/** No redeployment, service updates or start fallback. Each restart uses an
 * immutable Docker ID from this request, never a client-provided selector. */
export async function restartService(
  target: RuntimeTarget, stillAllowed: () => Promise<boolean>, grantActive: () => boolean = () => true,
) {
  if (restarting.has(target.appName)) throw new ToolError("A restart is already in progress for this service.");
  restarting.add(target.appName);
  let restarted = 0;
  try {
    return await bounded(40_000, async (signal) => {
      const rows = await candidates(target, false, signal);
      if (!rows.length) throw new RestartRefusal("No verified running containers to restart.");
      if (rows.length > MAX_RESTARTS) throw new RestartRefusal("Too many running containers to restart safely.");
      for (const row of rows) {
        signal.throwIfAborted();
        if (await stillAllowed() !== true) throw new Error("Scope changed");
        const { container, info: { State } } = await verified(target, row, signal, true);
        if (!isRunning(State) || grantActive() !== true) throw new Error("Restart no longer allowed");
        // No awaits between the last grant check and dispatch. Docker cannot
        // atomically combine inspection and restart or recall an issued POST.
        signal.throwIfAborted();
        await container.restart({ t: 10, abortSignal: signal });
        restarted++;
      }
      return { restarted };
    });
  } catch (error) {
    if (error instanceof RestartRefusal) throw error;
    throw new ToolError(`Restart incomplete. Docker confirmed ${restarted} ${restarted === 1 ? "restart" : "restarts"}. Check runtime before retrying.`);
  } finally {
    restarting.delete(target.appName);
  }
}
