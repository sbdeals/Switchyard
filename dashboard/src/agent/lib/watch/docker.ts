/** Docker, for what the watch reads from it. */
import "server-only";
import Docker from "dockerode";

export const docker = new Docker({ socketPath: process.env.DOCKER_SOCKET ?? "/var/run/docker.sock" });

/** Docker can hang. Then this look is skipped, not the watch. */
export function within<T>(work: Promise<T>, ms = 10_000): Promise<T> {
  let timer: NodeJS.Timeout;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Docker didn't answer in time.")), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}
