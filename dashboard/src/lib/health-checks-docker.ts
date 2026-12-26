import "server-only";
import Docker from "dockerode";
import { request } from "node:http";
import { isIPv4 } from "node:net";
import { parseHealthCheck, type HealthCheckConfig, type HealthSample } from "./health-checks";

const docker = new Docker({ socketPath: process.env.DOCKER_SOCKET ?? "/var/run/docker.sock" });
const deadline = () => AbortSignal.timeout(5000);

interface Task {
  ServiceID: string;
  DesiredState: string;
  Status: { State: string };
  NetworksAttachments?: { Network: { Spec: { Name: string } }; Addresses?: string[] }[];
}

export class TargetUnavailable extends Error {}

/** Keep the immutable Swarm ID across checks. A new service reusing a name
 * must be opted in separately, even if the Dokploy application ID survives. */
export async function localSwarm(appName: string, expectedId?: string) {
  if (!/^[a-zA-Z0-9][\w.-]{0,255}$/.test(appName) || (expectedId && !/^[a-z0-9]{1,64}$/.test(expectedId))) {
    throw new TargetUnavailable();
  }
  const info: Docker.Service = await docker.getService(expectedId ?? appName).inspect({ abortSignal: deadline() });
  if (!info.ID || !/^[a-z0-9]{1,64}$/.test(info.ID) || (expectedId && info.ID !== expectedId) ||
      info.Spec?.Name !== appName || !info.Spec.Mode?.Replicated ||
      info.Spec.Labels?.["com.docker.stack.namespace"] || info.Spec.Labels?.["com.docker.compose.project"]) {
    throw new TargetUnavailable();
  }
  return info;
}

async function taskAddress(id: string) {
  const tasks: Task[] = await docker.listTasks({
    filters: { service: [id], "desired-state": ["running"] }, abortSignal: deadline(),
  });
  for (const task of tasks) {
    if (task.ServiceID !== id || task.DesiredState !== "running" || task.Status.State !== "running") continue;
    for (const network of task.NetworksAttachments ?? []) {
      if (network.Network.Spec.Name !== "dokploy-network") continue;
      for (const cidr of network.Addresses ?? []) {
        const address = cidr.split("/")[0];
        if (isIPv4(address) && /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(address)) return address;
      }
    }
  }
  throw new TargetUnavailable();
}

/** Directly connect to a current task on the private overlay. No DNS lookup,
 * caller headers, cookies, reused connections, redirects or response bodies. */
export async function probeTask(id: string, port: number, config: HealthCheckConfig): Promise<HealthSample> {
  if (!parseHealthCheck(config) || !Number.isInteger(port) || port < 1 || port > 65535) throw new TargetUnavailable();
  const hostname = await taskAddress(id);
  const start = performance.now();
  return new Promise(resolve => {
    function finish(status: number | null) {
      resolve({ at: Date.now(), status, latencyMs: Math.round(performance.now() - start),
        ok: status !== null && status >= 200 && status < 300 });
    }
    const req = request({
      hostname, port, method: "GET", path: config.path, agent: false,
      signal: AbortSignal.timeout(config.timeoutMs),
    }, response => {
      finish(response.statusCode ?? null);
      response.destroy();
    });
    req.once("error", () => finish(null));
    req.end();
  });
}

/** Using the version observed before probing makes a concurrent deployment,
 * scale-down or manual restart win. Never stop/start a zero-replica service. */
export async function restartTask({ ID, Spec, Version, UpdateStatus }: Docker.Service) {
  const task = Spec?.TaskTemplate;
  const version = Version?.Index;
  if (!task || !("ContainerSpec" in task) || !task.ContainerSpec || !Number.isSafeInteger(version) ||
      (Spec?.Mode?.Replicated?.Replicas ?? 0) < 1 ||
      (UpdateStatus && !["completed", "rollback_completed"].includes(UpdateStatus.State ?? ""))) {
    throw new TargetUnavailable();
  }
  await docker.getService(ID).update({
    abortSignal: deadline(),
    _query: { version },
    _body: { ...Spec, TaskTemplate: { ...task, ForceUpdate: (task.ForceUpdate ?? 0) + 1 } },
  });
}
