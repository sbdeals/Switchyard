/** Whether what Dokploy knows about the apps can be copied as it is now. */
import "server-only";
import Docker from "dockerode";
import { execIn } from "../docker";
import { listContainers } from "../labels";

const docker = new Docker({ socketPath: process.env.DOCKER_SOCKET ?? "/var/run/docker.sock" });

/** Its database runs, and can be read from the beginning to the end. */
export async function settingsReadable(): Promise<boolean> {
  const [box] = await listContainers(docker, { filters: { label: ["com.docker.swarm.service.name=dokploy-postgres"], status: ["running"] } });
  return box !== undefined && execIn(box.Id, ["sh", "-c", 'exec pg_dump -U "$POSTGRES_USER" -f /dev/null "$POSTGRES_DB"']).then(() => true, () => false);
}
