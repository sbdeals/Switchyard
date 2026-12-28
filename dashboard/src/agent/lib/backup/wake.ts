/**
 * Whatever was frozen while it was copied goes on, whatever happened to the
 * program that froze it. The program writes down whom it will freeze before it
 * does (backup/backup.sh, "remember").
 */
import "server-only";
import Docker from "dockerode";

const docker = new Docker({ socketPath: process.env.DOCKER_SOCKET ?? "/var/run/docker.sock" });
const KEEPER = "switchyard-backup-copy";
/** For an app that stands still while one of its folders gets storage (../storage.ts). */
export const STORAGE_KEEPER = "switchyard-storage-copy";
export const LIST = "switchyard.wakes";
const status = (error: unknown) => (error as { statusCode?: number } | null)?.statusCode;
const lookAtKeeper = (name = KEEPER) => docker.getContainer(name).inspect().catch((error) => { if (status(error) === 404) return null; throw error; });
const listOf = (keeper: Docker.ContainerInspectInfo) => (keeper.Config.Labels[LIST] ?? "").split(" ").filter(Boolean);

/** Whether the program has switched this container off, for as long as it changes its files. */
export async function isHeld(id: string): Promise<boolean> {
  const keeper = await lookAtKeeper();
  return keeper !== null && listOf(keeper).some((one) => one.startsWith("stopped:") && id.startsWith(one.slice("stopped:".length).split("=")[0]));
}

/**
 * Only while the program isn't running. Says "unfinished" if files were about
 * to change places: then the program has to finish that itself, before the
 * apps may start again.
 */
export async function wakeFrozen(name = KEEPER): Promise<"nothing" | "woken" | "unfinished"> {
  const keeper = await lookAtKeeper(name);
  if (!keeper) return "nothing";
  const list = listOf(keeper);
  if (list.some((one) => !one.startsWith("frozen:"))) return "unfinished";
  const results = await Promise.allSettled(list.map(async (one) => {
    await docker.getContainer(one.slice("frozen:".length)).unpause().catch((error) => {
      // It is gone, or goes on already. Docker says 500 to that.
      if (status(error) !== 404 && !/not paused|not running/i.test(String(error))) throw error;
    });
  }));
  const failed = results.find((result) => result.status === "rejected");
  // The list stays until everybody is awake.
  if (failed) throw failed.reason;
  await docker.getContainer(name).remove({ force: true, v: true }).catch((error) => { if (status(error) !== 404) throw error; });
  return "woken";
}
