import { agentContainers } from "./agent-containers.js";
import type { SwitchyardConfig } from "./config.js";
import { docker } from "./docker.js";
import { connectDokployClient, DokployAuthError } from "./dokploy-api.js";

/**
 * Self-heal compose stacks after loss of Docker Desktop VM config.
 *
 * Docker Desktop keeps /etc/dokploy inside its Linux VM, and the VM's root
 * filesystem can be rebuilt while Docker preserves its volume data. With
 * its database intact, Dokploy regenerates its own Traefik config on boot,
 * but previously-deployed compose stacks are left broken:
 * their working dirs (/etc/dokploy/compose/<app>) are gone, docker auto-creates
 * the missing bind sources as directories the moment a container starts, and
 * `compose up` then reuses those wedged containers ("not a directory" mount
 * errors, config readers crash-looping on a directory where a file belongs).
 *
 * Repair rule: a stack whose last deploy succeeded (composeStatus "done") but
 * that has no RUNNING container — or that has containers stuck in "created"
 * (compose up wedged mid-creation) — is broken. Remove its leftover containers
 * (never its volumes) and ask Dokploy to redeploy; Dokploy rewrites the
 * working dir and template mount files from its surviving database. This
 * cannot restore deleted data: "Reset to factory defaults", "Clean / Purge
 * data", and uninstalling Docker Desktop delete containers, images, and
 * volumes. Named-volume persistence is not a backup. No-op when everything
 * is running.
 */

export interface RepairResult {
  /** Deployed local stacks examined. */
  checked: number;
  /** Stack names that were torn down and redeployed. */
  repaired: string[];
  /** Human-readable descriptions of stacks that could not be repaired. */
  failures: string[];
}

// Agent Activity recognizes the automatic redeploy even if the dashboard was offline.
const MADE_AGAIN = "Made again by Switchyard, because its containers were gone";

export async function repairComposeStacks(
  cfg: SwitchyardConfig,
  log: (msg: string) => void,
  configPath?: string,
  runDocker: typeof docker = docker,
): Promise<RepairResult> {
  const result: RepairResult = { checked: 0, repaired: [], failures: [] };
  if (!cfg.adminEmail || !cfg.adminPassword) return result;

  const base = `http://localhost:${cfg.dokployPort}`;
  let client;
  try {
    client = await connectDokployClient({ base, email: cfg.adminEmail, password: cfg.adminPassword, configPath });
  } catch (error) {
    if (error instanceof DokployAuthError && ["invalid", "unreachable"].includes(error.reason)) return result;
    throw error;
  }

  const projects = await client.request("project.all");
  for (const composeId of collectComposeIds(projects)) {
    let name = composeId;
    try {
      const one = await client.request<Record<string, unknown>>(
        `compose.one?composeId=${encodeURIComponent(composeId)}`,
      );
      name = typeof one.name === "string" && one.name ? one.name : composeId;
      const appName = typeof one.appName === "string" ? one.appName : "";
      // serverId set = stack lives on a remote Dokploy server; the local
      // docker CLI can't see it, so "no containers" would be a false alarm.
      if (!appName || one.composeStatus !== "done" || one.serverId || one.composeType === "stack") continue;
      result.checked++;

      const inspect = async () => {
        const ps = await runDocker([
          "ps", "-a", "--filter", `label=com.docker.compose.project=${appName}`,
          "--format", "{{.ID}}\t{{.State}}",
        ]);
        if (ps.code !== 0) throw new Error(ps.stderr.trim() || "docker ps failed");
        return parseContainerRows(ps.stdout);
      };
      if (!needsRepair(await inspect())) continue;
      const { copying, held } = await agentContainers(runDocker);
      if (copying || held) {
        log("Skipping automatic Compose repairs while Switchyard has a backup or restore in progress.");
        return result;
      }
      // A copy may have just finished and woken up its containers.
      const rows = await inspect();
      if (!needsRepair(rows)) continue;

      log(`${name}: last deploy succeeded but its containers are gone or wedged — repairing (Docker VM reset?).`);
      const stale = rows.map((r) => r.id);
      if (stale.length > 0) {
        const rm = await runDocker(["rm", "-f", ...stale]);
        if (rm.code !== 0) throw new Error(`removing stale containers failed: ${rm.stderr.trim()}`);
      }
      await client.request("compose.redeploy", { method: "POST", body: { composeId, title: MADE_AGAIN, description: "" } });
      result.repaired.push(name);
    } catch (e) {
      result.failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return result;
}

export interface ContainerRow {
  id: string;
  state: string;
}

/** Parse `docker ps --format '{{.ID}}\t{{.State}}'` output. */
export function parseContainerRows(stdout: string): ContainerRow[] {
  return stdout
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const [id = "", state = ""] = line.split("\t");
      return { id: id.trim(), state: state.trim() };
    })
    .filter((row) => row.id.length > 0);
}

/**
 * Broken = zero running containers (all gone, or only restart-looping /
 * exited leftovers), or any container stuck in "created" — a healthy stack
 * never leaves containers in created state after a successful deploy, while
 * one-shot helpers exiting beside running siblings is normal.
 */
export function needsRepair(rows: ContainerRow[]): boolean {
  if (rows.some((row) => row.state === "paused")) return false;
  const anyRunning = rows.some((row) => row.state === "running");
  const anyCreated = rows.some((row) => row.state === "created");
  return !anyRunning || anyCreated;
}

/**
 * `project.all` nests compose services under project -> environments (and the
 * shape has shifted across Dokploy versions) — walk the whole tree for
 * composeId strings instead of pinning it.
 */
export function collectComposeIds(tree: unknown): string[] {
  const ids = new Set<string>();
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node === null || typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    if (typeof record.composeId === "string" && record.composeId) ids.add(record.composeId);
    for (const value of Object.values(record)) walk(value);
  };
  walk(tree);
  return [...ids];
}
