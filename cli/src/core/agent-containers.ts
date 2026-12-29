import { docker, type RunResult } from "./docker.js";
import { UserError } from "./errors.js";

type Runner = (args: string[]) => Promise<RunResult>;

// dashboard/src/agent/lib/containers.ts attaches this label to its own containers.
// Workload names alone never authorize a stop, even if they match one of our names.
const SIDECARS = new Set(["switchyard-assistant", "switchyard-door", "switchyard-models", "switchyard-voice"]);
const KEEPERS = new Set(["switchyard-backup-copy", "switchyard-storage-copy"]);
export const isAgentContainer = (name: string): boolean =>
  name === "switchyard-backup" || KEEPERS.has(name) || SIDECARS.has(name);

export async function agentContainers(runDocker: Runner = docker) {
  const result = await runDocker([
    "ps", "--all", "--no-trunc", "--filter", "label=switchyard.managed=true", "--format",
    '{{.Names}}\t{{.ID}}\t{{.State}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.swarm.service.name"}}\t{{.Label "switchyard.wakes"}}',
  ]);
  if (result.code !== 0) throw new UserError("Could not check whether a Switchyard backup is in progress.");
  const sidecars: string[] = [];
  let copying = false, held = false;
  for (const row of result.stdout.split(/\r?\n/)) {
    const [name, id, state, project, service, wakes] = row.split("\t");
    if (!name || !id || project || service) continue;
    const active = state === "running" || state === "restarting" || state === "paused";
    if (active && name === "switchyard-backup") copying = true;
    // After an interrupted copy the dashboard alone knows when it is safe to wake these apps.
    if (wakes && KEEPERS.has(name)) held = true;
    if (active && SIDECARS.has(name)) sidecars.push(id);
  }
  return { copying, held, sidecars };
}

/** Before changing the control plane. An interrupted backup needs the dashboard to start again. */
export async function checkAgentBackup(action: "start" | "stop", runDocker: Runner = docker): Promise<string[]> {
  const { copying, held, sidecars } = await agentContainers(runDocker);
  if (copying || (action === "stop" && held)) {
    throw new UserError("A Switchyard backup or restore is unfinished. Check Backups in Agent and retry when it finishes.");
  }
  return sidecars;
}

/** The dashboard is off and cannot restart its helpers. Preserve their containers and volumes. */
export async function stopAgentContainers(sidecars: string[], runDocker: Runner = docker): Promise<void> {
  if (sidecars.length === 0) return;
  const stopped = await runDocker(["stop", ...sidecars]);
  if (stopped.code !== 0) throw new UserError("Could not stop the Switchyard Agent containers.");
}
