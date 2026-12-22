import { DATABASE_VOLUMES, DOKPLOY_SECRETS, STORE_VOLUME } from "./config.js";
import { docker } from "./docker.js";
import { networkHasWorkloads } from "./network-workloads.js";
import { noSwarm } from "./swarm.js";

/** Failed listings are unknown, never evidence that data was removed.
 * Only a shared network with verified workload attachments may survive. */
export async function inspectPurgeResources(): Promise<{ removedVolumes: string[]; error?: string }> {
  const resources = {
    network: ["dokploy-network"],
    secret: DOKPLOY_SECRETS,
    volume: ["dokploy", ...DATABASE_VOLUMES, "dokploy-redis", STORE_VOLUME],
  };
  const remaining: string[] = [];
  const unverified: string[] = [];
  const removedVolumes: string[] = [];
  for (const [kind, names] of Object.entries(resources)) {
    const res = await docker([kind, "ls", "--format", "{{.Name}}"]);
    if (res.code !== 0 && !noSwarm(res)) {
      unverified.push(`${kind}: ${names.join(", ")} (${res.stderr.trim() || `exit ${res.code}`})`);
      continue;
    }
    const present = new Set(res.stdout.split(/\r?\n/).map((name) => name.trim()));
    for (const name of names) {
      if (kind === "network" && present.has(name)) {
        try {
          if (await networkHasWorkloads()) continue;
        } catch (error) {
          unverified.push(`network attachments: ${String(error)}`);
        }
      }
      if (present.has(name)) remaining.push(`${kind}: ${name}`);
      else if (kind === "volume") removedVolumes.push(name);
    }
  }
  if (!remaining.length && !unverified.length) return { removedVolumes };
  const detail = [
    remaining.length ? `Resources still present:\n  ${remaining.join("\n  ")}` : "",
    unverified.length ? `Could not verify removal:\n  ${unverified.join("\n  ")}` : "",
  ].filter(Boolean).join("\n");
  return {
    removedVolumes,
    error: `Purge incomplete.\n${detail}\nResolve the Docker errors and retry \`switchyard down --purge --yes\`.`,
  };
}
