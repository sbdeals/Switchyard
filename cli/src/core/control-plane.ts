import { checkAgentBackup, isAgentContainer, stopAgentContainers } from "./agent-containers.js";
import { DATABASE_VOLUMES, DOKPLOY_SECRETS, STORE_SERVICE, STORE_VOLUME } from "./config.js";
import { docker, type RunResult } from "./docker.js";
import { UserError } from "./errors.js";
import { LOCAL_INGRESS_CONTAINER } from "./local-ingress.js";
import { networkHasWorkloads } from "./network-workloads.js";
import { noSwarm } from "./swarm.js";
import { CONTAINER_NAME, NETWORK_NAME } from "./switchyard-container.js";
import { sleep } from "./util.js";

export const CONTROL_PLANE_STOP_NOTICE =
  "Deployed apps, Compose stacks, and databases keep running; their volumes are kept. " +
  "Stopping ingress can make their URLs unavailable.";

export const CONTROL_PLANE_RESET_NOTICE =
  "Deletes Dokploy project/deployment metadata, the admin account, and control-plane data (including metrics). " +
  "Deployed apps, Compose stacks, databases, and their volumes are NOT removed. " +
  "They can keep running but become orphaned from the new Dokploy install. " +
  "For a clean install, remove workloads through Dokploy before resetting.";

type ResourceKind = "container" | "service" | "network" | "secret" | "volume";
export interface ControlPlaneResource {
  kind: ResourceKind;
  name: string;
}

// These exact names are reserved by the existing provisioner, including
// legacy installs without labels. Never infer workload ownership from a name
// prefix, a generic Compose/Swarm label, or membership of the shared network.
const RESOURCES: ControlPlaneResource[] = [
  ...[CONTAINER_NAME, LOCAL_INGRESS_CONTAINER, "dokploy-traefik", "switchyard-http-logs"].map((name) => ({ kind: "container" as const, name })),
  ...["dokploy", "dokploy-postgres", "dokploy-redis", STORE_SERVICE].map((name) => ({ kind: "service" as const, name })),
  { kind: "network", name: NETWORK_NAME },
  ...DOKPLOY_SECRETS.map((name) => ({ kind: "secret" as const, name })),
  ...["dokploy", ...DATABASE_VOLUMES, "dokploy-redis", STORE_VOLUME].map((name) => ({ kind: "volume" as const, name })),
];

/** Pure inventory -> removals. Workloads and their volumes are never included. */
export function planControlPlaneDown(
  inventory: readonly ControlPlaneResource[],
  purge: boolean,
): ControlPlaneResource[] {
  return RESOURCES.filter((resource) =>
    (purge || resource.kind === "container" || resource.kind === "service") &&
    inventory.some((item) => item.kind === resource.kind && item.name === resource.name),
  ).map((resource) => ({ ...resource }));
}

type DockerRunner = (args: string[]) => Promise<RunResult>;

/** Control plane only; injected I/O lets node:test prove the scope without Docker. */
export async function downControlPlane(
  purge: boolean,
  log: (message: string) => void,
  runDocker: DockerRunner = docker,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<void> {
  const kinds: ResourceKind[] = purge
    ? ["container", "service", "network", "secret", "volume"]
    : ["container", "service"];
  // Finish inventory before the first mutation. A failed listing is not an
  // empty engine, and must not allow a partial reset to look successful.
  const inventory: ControlPlaneResource[] = [];
  for (const kind of kinds) {
    const args = kind === "container"
      ? ["ps", "--all", "--format", "{{.Names}}"]
      : [kind, "ls", "--format", "{{.Name}}"];
    const res = await runDocker(args);
    if (res.code !== 0 && !noSwarm(res)) throw new UserError(`Listing ${kind}s failed: ${res.stderr.trim()}`);
    for (const name of res.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)) {
      inventory.push({ kind, name });
    }
  }
  const plan = planControlPlaneDown(inventory, purge);
  const sidecars = inventory.some(({ kind, name }) => kind === "container" && isAgentContainer(name))
    ? await checkAgentBackup("stop", runDocker) : [];
  // Stop the Agent after the dashboard, before stopping the services it depends on.
  if (!plan.some(({ kind, name }) => kind === "container" && name === CONTAINER_NAME)) {
    await stopAgentContainers(sidecars, runDocker);
  }
  log(purge ? CONTROL_PLANE_RESET_NOTICE : CONTROL_PLANE_STOP_NOTICE);
  const services = RESOURCES.filter((item) => item.kind === "service").map((item) => item.name);
  // Swarm service removal returns before its task containers disappear. Until
  // then they hold the data that a reset deletes and the port that `up` needs.
  let stopped = false;
  const waitUntilStopped = async () => {
    log("Waiting until they have stopped (up to 60 seconds) ...");
    for (let attempt = 0; ; attempt++) {
      const remainingServices = await runDocker(["service", "ls", "--format", "{{.Name}}"]);
      const ps = await runDocker([
        "ps", "--all", "--filter", "label=com.docker.swarm.service.name",
        "--format", '{{.Label "com.docker.swarm.service.name"}}',
      ]);
      if ((remainingServices.code !== 0 && !noSwarm(remainingServices)) || ps.code !== 0) {
        throw new UserError(`Checking control-plane tasks failed: ${remainingServices.stderr.trim()} ${ps.stderr.trim()}`);
      }
      if (!`${remainingServices.stdout}\n${ps.stdout}`.split(/\r?\n/).some((line) => services.includes(line.trim()))) break;
      if (attempt === 30) throw new UserError("Dokploy didn't stop. No data was deleted. Try again.");
      await wait(2000);
    }
    stopped = true;
  };
  const failures: string[] = [];
  for (const { kind, name } of plan) {
    if (kind !== "container" && kind !== "service" && !stopped) await waitUntilStopped();
    log(`Removing control-plane ${kind} ${name} ...`);
    const args = kind === "container" ? ["rm", "-f", name] : [kind, "rm", name];
    let res = await runDocker(args);
    for (let i = 0; i < 10 && res.code !== 0 && /in use|has active endpoints/i.test(res.stderr); i++) {
      await wait(2000);
      res = await runDocker(args);
    }
    if (kind === "network" && res.code !== 0 && /in use|has active endpoints/i.test(res.stderr)) {
      try {
        if (await networkHasWorkloads(runDocker)) {
          log(`Keeping ${name}: it still has attached workloads.`);
          continue;
        }
      } catch (error) {
        log(String(error)); // Unknown attachments cannot excuse a survivor.
      }
    }
    if (res.code !== 0 && !/not found|no such/i.test(res.stderr)) {
      const message = `Removing control-plane ${kind} ${name} failed: ${res.stderr.trim()}`;
      // Failed process removal must not delete metadata out from under it.
      if (kind === "container" || kind === "service") throw new UserError(message);
      failures.push(message);
    }
    if (kind === "container" && name === CONTAINER_NAME) await stopAgentContainers(sidecars, runDocker);
  }
  if (!stopped) await waitUntilStopped();
  if (failures.length) throw new UserError(failures.join("\n"));
}
