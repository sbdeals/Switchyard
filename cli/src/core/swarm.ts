import { docker, dockerOk, parseJsonLines, type RunResult } from "./docker.js";
import { UserError } from "./errors.js";
import { sleep } from "./util.js";

export interface PublishedPort {
  Protocol: string;
  TargetPort: number;
  PublishedPort: number;
  PublishMode: string;
}

/** Docker refuses to list services and secrets when no Swarm runs. Then there are none. */
export const noSwarm = (result: RunResult): boolean => /Use "docker swarm init"/.test(result.stderr);

export async function serviceExists(name: string): Promise<boolean> {
  return dockerOk(["service", "inspect", name, "--format", "{{.ID}}"]);
}

/**
 * The host port a Swarm service publishes for a target port, if any. Docker only
 * opens the last one if the settings list several, as after a move with 0.2.0.
 */
export async function servicePublishedPort(
  name: string,
  targetPort = 3000,
): Promise<PublishedPort | null> {
  const res = await docker([
    "service",
    "inspect",
    name,
    "--format",
    "{{if .Endpoint.Ports}}{{json .Endpoint.Ports}}{{else}}{{json .Spec.EndpointSpec.Ports}}{{end}}",
  ]);
  if (res.code !== 0) return null;
  const txt = res.stdout.trim();
  if (!txt || txt === "null") return null;
  try {
    const ports = JSON.parse(txt) as PublishedPort[];
    return ports.filter((p) => p && p.TargetPort === targetPort && (p.Protocol ?? "tcp") === "tcp" &&
      Number.isInteger(p.PublishedPort) && p.PublishedPort >= 1 && p.PublishedPort <= 65535).at(-1) ?? null;
  } catch {
    return null;
  }
}

interface ServiceLsRow {
  Name: string;
  Replicas: string; // "1/1"
}

/** Poll `docker service ls` until every named service reports n/n (n > 0). */
export async function waitServicesConverged(
  names: string[],
  timeoutMs: number,
  onTick?: (pending: string[]) => void,
): Promise<boolean> {
  const start = Date.now();
  let answered = start;
  for (;;) {
    const res = await docker(["service", "ls", "--format", "json"]);
    if (res.code === 0) {
      answered = Date.now();
      const rows = parseJsonLines<ServiceLsRow>(res.stdout);
      const pending = names.filter((n) => {
        const row = rows.find((r) => r.Name === n);
        if (!row) return true;
        const m = /^(\d+)\/(\d+)$/.exec(row.Replicas);
        return !m || m[1] !== m[2] || m[2] === "0";
      });
      if (pending.length === 0) return true;
      onTick?.(pending);
    } else if (Date.now() - answered >= 60_000) {
      throw new UserError(`Docker has stopped answering: ${res.stderr.trim()}\nStart it again, then re-run \`switchyard up\`.`);
    }
    if (Date.now() - start >= timeoutMs) return false;
    await sleep(3000);
  }
}
