/** Docker, for what the watch reads from it. */
import "server-only";
import Docker from "dockerode";
import { listContainers, routerIn, ROUTERS } from "../labels";

export const docker = new Docker({ socketPath: process.env.DOCKER_SOCKET ?? "/var/run/docker.sock" });

/** A manually managed Dokploy router can run even when Desktop's own router is off. */
export async function runningRouter(abortSignal: AbortSignal): Promise<string | undefined> {
  const containers = await listContainers(docker, { filters: { name: ROUTERS }, abortSignal });
  return ROUTERS.find((name) => containers.some((item) => item.State === "running" && routerIn(item) === name));
}

/** Docker can hang. Then this look is skipped, not the watch. */
export function within<T>(work: Promise<T>, ms = 10_000): Promise<T> {
  let timer: NodeJS.Timeout;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Docker didn't answer in time.")), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}
