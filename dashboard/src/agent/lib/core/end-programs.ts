/**
 * Docker lets a program run on when the line to it is cut, and then nobody can
 * stop it. So whatever goes on for longer is started with a name in its
 * environment, and is ended by looking for that name. Everything that it
 * started itself carries the name as well.
 */
import "server-only";
import Docker from "dockerode";
import { execIn } from "../docker";

const docker = new Docker({ socketPath: process.env.DOCKER_SOCKET ?? "/var/run/docker.sock" });

const withEach = (what: string) => `for p in /proc/[0-9]*; do
  id=$(tr '\\0' '\\n' 2>/dev/null <"$p/environ" | sed -n "s/^$1=//p")
  [ -n "$id" ] && [ "$id" = "\${3:-$id}" ] && ${what}
done
true`;
const END = withEach('kill "-$2" "${p#/proc/}" 2>/dev/null');
const TELL = withEach('cat "$p/stat" 2>/dev/null');

/** `name`: of the variable. Without an `id`, everything that carries the name in there. */
export async function endPrograms({ container, user, name, id = "", signal = "HUP" }: {
  container: string; user?: string; name: string; id?: string; signal?: "HUP" | "TERM" | "KILL";
}): Promise<void> {
  const run = await docker.getContainer(container).exec({ Cmd: ["sh", "-c", END, "sh", name, signal, id], AttachStdout: true, ...(user ? { User: user } : {}) });
  const line = await run.start({ hijack: true });
  await new Promise<void>((resolve) => { line.on("end", resolve).on("close", resolve).on("error", () => resolve()).resume(); });
}

/** What Linux counts for each program that carries this one, a line like "7 (bash) S 1 7 …". It stays the same while the program only waits. */
export async function programsWith({ container, user, name, id }: { container: string; user?: string; name: string; id: string }): Promise<string> {
  return (await execIn(container, ["sh", "-c", TELL, "sh", name, "", id], user)).trim();
}
