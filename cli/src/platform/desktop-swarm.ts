import { docker } from "../core/docker.js";
import { UserError } from "../core/errors.js";
import { sleep } from "../core/util.js";

export type SwarmCheck = { engineId: string; inactive: boolean };

// Request just the fields we need. Never log raw daemon output (init prints join tokens).
const INFO = "[{{json .ID}},{{json .Swarm.LocalNodeState}},{{json .Swarm.ControlAvailable}},{{json .Swarm.Error}}]";
const CHECK = "Check `docker context show` and `docker info`, then retry when the intended local Swarm manager is ready.";
const TRANSIENT = /not a swarm manager|leader|quorum|unavailable|timeout|timed out|deadline|connect|EOF/i;

function parseInfo(stdout: string) {
  const invalid = new UserError(`Docker returned incomplete Swarm information. ${CHECK}`);
  let fields: unknown;
  try {
    fields = JSON.parse(stdout);
  } catch {
    throw invalid;
  }
  if (!Array.isArray(fields)) throw invalid;
  const [id, state, control, error] = fields;
  if (typeof id !== "string" || !id.trim() || typeof state !== "string" ||
      typeof control !== "boolean" || typeof error !== "string") throw invalid;
  return { id, state, control, error };
}

/** A failed inspection need not mean missing. On a race, start over at manager verification. */
async function ensureNetwork(run: typeof docker): Promise<boolean> {
  const network = await run(["network", "inspect", "dokploy-network", "--format", "{{.Driver}} {{.Scope}} {{.Attachable}}"]);
  if (network.code === 0) {
    if (network.stdout.trim() !== "overlay swarm true") {
      throw new UserError("An incompatible dokploy-network already exists. Switchyard needs an attachable Swarm overlay. Check the Docker context before retrying.");
    }
    return true;
  }
  if (!/\b(?:network dokploy-network not found|no such network: dokploy-network)$/i.test(network.stderr.trim())) return false;
  const created = await run(["network", "create", "--driver", "overlay", "--attachable", "dokploy-network"]);
  if (created.code === 0) return true;
  if (!created.stderr || TRANSIENT.test(created.stderr) || /already exists/i.test(created.stderr)) return false;
  throw new UserError(`Docker could not create the dokploy-network overlay. Check Docker's network settings and permissions. ${CHECK}`);
}

/**
 * Preflight is read-only, before interpreting missing services as a new install.
 * Provisioning rechecks the same engine. Never initialize a node we saw in a
 * swarm, even if a restarting daemon temporarily reports it as inactive.
 */
export async function ensureDesktopSwarm(
  log: (message: string) => void,
  { preflight = false, swarm, run = docker, wait = sleep }: {
    preflight?: boolean;
    swarm?: SwarmCheck;
    run?: typeof docker;
    wait?: typeof sleep;
  } = {},
): Promise<SwarmCheck> {
  let engineId = swarm?.engineId;
  let mayInit = swarm?.inactive ?? true;
  let advertise = false;
  const deadline = Date.now() + 60_000;
  let problem = "Docker is not responding.";
  const probe: typeof docker = (args) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new UserError(`${problem} ${CHECK}`);
    return run(args, { timeout: Math.min(10_000, remaining) });
  };
  for (let attempt = 0; attempt < 30 && Date.now() < deadline; attempt++) {
    if (attempt > 0) {
      if (attempt === 1) log("Waiting for Docker Swarm manager readiness ...");
      await wait(2_000);
    }
    const info = await probe(["info", "--format", INFO]);
    if (info.code !== 0) {
      problem = "Docker is not responding.";
      continue;
    }
    const { id, state, control, error } = parseInfo(info.stdout);
    engineId ??= id;
    if (id !== engineId) throw new UserError(`The Docker engine changed during startup. ${CHECK}`);
    if (/certificate has expired|not valid after|not yet valid/i.test(error)) {
      throw new UserError(
        "Docker Swarm's certificate has expired or isn't valid yet. Check your computer's date, time and Docker context. " +
        "If they're correct, back up Docker's data and recover the existing Swarm manager before retrying. Do not reset Docker or leave the swarm.",
      );
    }
    if (state === "locked") throw new UserError("Docker Swarm is locked. Unlock the existing manager in Docker, then try again.");
    if (mayInit && state === "inactive" && !control && !error) {
      if (preflight) return { engineId, inactive: true };
      const init = await probe(["swarm", "init", ...(advertise ? ["--advertise-addr", "127.0.0.1"] : [])]);
      if (init.code !== 0 && !advertise && init.stderr.includes("--advertise-addr")) {
        // Multiple interfaces on WSL. Verify this is still the same inactive engine first.
        advertise = true;
        continue;
      }
      if (init.code !== 0 && init.stderr && !TRANSIENT.test(init.stderr) && !/already part of a swarm/i.test(init.stderr)) {
        throw new UserError(`Docker could not initialize Swarm. Check the Docker engine logs and networking settings. ${CHECK}`);
      }
      // Even a successful init does not mean the manager can accept requests.
      mayInit = false;
      problem = "Docker Swarm did not finish initializing.";
      continue;
    }
    mayInit = false;
    if (state !== "active" || !control || error) {
      problem = state === "active" && !control
        ? "This Docker node has no Swarm manager control. It may be a worker."
        : "Docker Swarm could not start its manager. Check the Swarm error in `docker info`.";
      continue;
    }
    const nodes = await probe(["node", "ls", "--quiet"]);
    if (nodes.code !== 0 || !nodes.stdout.trim()) {
      problem = "Docker reports a Swarm manager, but it cannot list nodes. Check manager quorum.";
      continue;
    }
    if (preflight || await ensureNetwork(probe)) return { engineId, inactive: false };
    problem = "Docker could not verify dokploy-network. Check network permissions.";
  }
  throw new UserError(`${problem} ${CHECK}`);
}
