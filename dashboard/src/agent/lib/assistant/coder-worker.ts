/**
 * Codex speaks to its provider from the helper's home. Its commands run here,
 * in a different container with no network, sign-in, or other job folders.
 */
import "server-only";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { boxState, removeBox, runInBox, startOnce, type Ran } from "../containers";
import { HELPER } from "./helper-home";
import { ASSISTANT, CODER_PROXY, HELPER_HOME, HELPER_USER, HELPER_WORKSPACE, SHARED_GROUP } from "./home";
import { CODER_PROXY_VOLUME, DATA_VOLUME, HELPER_VOLUME } from "./runtime";

export const isJobFolderName = (name: string): boolean => typeof name === "string" && /^[\p{L}\p{N}_][\p{L}\p{N} ._-]{0,59}$/u.test(name);
export const coderWorkerName = (jobId: string): string => `switchyard-coder-${createHash("sha256").update(jobId).digest("hex").slice(0, 24)}`;

const PATCH = "/usr/local/bin/apply_patch";
// Codex dispatches apply_patch by the name of the executable. Mount just the
// vendor binary, never the helper's package directory, config or login files.
const vendor = (arch: string, cpu: string) =>
  `.local/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-${arch}/vendor/${cpu}-unknown-linux-musl/bin/codex`;
const BINARIES = [vendor("x64", "x86_64"), vendor("arm64", "aarch64")];

const ENV = {
  HOME: "/tmp", TMPDIR: "/tmp", XDG_RUNTIME_DIR: "/tmp",
  PATH: "/opt/hermes/.venv/bin:/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8",
};
const proxy = "http://127.0.0.1:3128";
const direct = "localhost,127.0.0.1";
const PROXIED = { ...ENV, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, NO_PROXY: direct, no_proxy: direct };

// Standard web clients expect a TCP proxy. Only the local end is reachable,
// and the door rechecks every destination and closes tunnels on revocation.
const BRIDGE = `
const { createServer, connect } = require("node:net");
createServer({ allowHalfOpen: true }, (client) => {
  const door = connect({ path: "${CODER_PROXY}/web.sock", allowHalfOpen: true });
  const end = () => { client.destroy(); door.destroy(); };
  client.on("error", end).on("close", end);
  door.on("error", end).on("close", end);
  client.pipe(door).pipe(client);
}).listen(3128, "127.0.0.1");
setTimeout(() => process.exit(0), 7200000);
`;

/**
 * Docker mounts a volume subpath by name. Refuse links on the way there, and
 * check the identities again inside the worker before it sees any command.
 * This also catches a directory replaced between checking and mounting it.
 */
const CHECK = `
import os, stat, sys
def directory(path):
    flags = os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open("/", flags)
    for part in path.strip("/").split("/"):
        child = os.open(part, flags, dir_fd=fd)
        os.close(fd)
        fd = child
    return fd
def identity(fd):
    s = os.fstat(fd)
    return f"{s.st_dev}:{s.st_ino}"
folder, *choices = sys.argv[1:]
if len(choices) > 1:
    os.umask(0o002)
    try: os.mkdir(folder, 0o775)
    except FileExistsError: pass
root = directory(folder)
index = {"x86_64": 0, "aarch64": 1}[os.uname().machine] if len(choices) > 1 else 0
parent, name = os.path.split(choices[index])
fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory(parent))
s = os.fstat(fd)
if not stat.S_ISREG(s.st_mode) or s.st_nlink != 1 or not s.st_mode & 0o111 or os.read(fd, 4) != b"\\x7fELF":
    sys.exit(1)
print(index, identity(root), identity(fd))
`;

async function check(box: string, folder: string, binaries: string[], signal: AbortSignal) {
  const { code, out } = await runInBox(box, ["python3", "-I", "-S", "-c", CHECK, folder, ...binaries], {
    user: HELPER, signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]), most: 1024,
  });
  const result = /^(\d+) (\d+:\d+ \d+:\d+)$/.exec(out.trim());
  if (code || !result || !binaries[Number(result[1])]) throw new Error("The work folder or Codex executable could not be verified.");
  return { index: Number(result[1]), identity: result[2] };
}

// Resolve the directory again in the worker. A link in a subfolder must not
// turn /tmp or a location in the base image into the job's working directory.
const RUN = `
import os, sys
folder, cwd, *command = sys.argv[1:]
os.chdir(cwd)
if os.path.commonpath([os.getcwd(), folder]) != folder:
    sys.exit("Choose a directory in the job folder.")
os.umask(0o002)
os.execvp(command[0], command)
`;

export interface CoderWorker {
  readonly folder: string;
  readonly internet?: boolean;
  run(options: { command: string[]; cwd?: string; input?: Buffer; signal?: AbortSignal }): Promise<Ran>;
}

export async function withCoderWorker<T>(
  { folder, jobId, signal, internet = false }: { folder: string; jobId: string; signal: AbortSignal; internet?: boolean },
  work: (worker: CoderWorker) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  if (!isJobFolderName(folder)) throw new Error("Choose a single folder in the workspace.");
  const assistant = await boxState(ASSISTANT);
  if (!assistant?.running || !assistant.imageId) throw new Error("The assistant's computer is not running.");

  const root = `${HELPER_WORKSPACE}/${folder}`;
  const before = await check(ASSISTANT, root, BINARIES.map((file) => `${HELPER_HOME}/${file}`), signal);
  const name = coderWorkerName(jobId);
  const env = internet ? PROXIED : ENV;
  const clean = ["env", "-i", ...Object.entries(env).map(([key, value]) => `${key}=${value}`)];
  signal.throwIfAborted();
  await startOnce({
    name, image: assistant.imageId, networks: ["none"], readOnly: true,
    user: HELPER, groups: [String(SHARED_GROUP)], workdir: "/", env,
    // Expire even if the dashboard dies. No work or prompts go to Docker's logs.
    ...(internet
      ? { entrypoint: ["node"], command: ["-e", BRIDGE], volumes: { [CODER_PROXY_VOLUME]: `${CODER_PROXY}:ro` } }
      : { entrypoint: ["/bin/sleep"], command: ["7200"] }),
    autoRemove: true,
    init: true, memoryMb: 1024, pids: 256, stopSeconds: 1,
    tmpfs: { "/tmp": `uid=${HELPER_USER},gid=${HELPER_USER},mode=700,size=256m` },
    files: [
      { volume: DATA_VOLUME, file: `workspace/${folder}`, at: root, write: true },
      { volume: HELPER_VOLUME, file: BINARIES[before.index], at: PATCH, write: false },
    ],
  });

  // Closing a Docker exec stream alone leaves its children running.
  let removing: Promise<void> | undefined;
  const remove = () => (removing ??= removeBox(name));
  const cancel = () => { void remove().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    const mounted = await check(name, root, [PATCH], signal);
    if (mounted.identity !== before.identity) throw new Error("The work folder or Codex executable changed while starting.");
    signal.throwIfAborted();
    const result = await work({
      folder: root, internet,
      async run({ command, cwd = root, signal: local, input }) {
        const stopped = local ? AbortSignal.any([signal, local]) : signal;
        stopped.throwIfAborted();
        if (removing) throw new Error("The coding worker has already stopped.");
        const directory = posix.resolve(root, cwd);
        if (cwd.includes("\0") || cwd.includes("\\") || cwd.split("/").includes("..") || (directory !== root && !directory.startsWith(root + "/"))) {
          throw new Error("Choose a directory in the job folder.");
        }
        if (!command[0] || command.some((word) => word.includes("\0"))) throw new Error("The command is missing or invalid.");
        local?.addEventListener("abort", cancel, { once: true });
        try {
          const ran = await runInBox(name, [...clean, "python3", "-I", "-S", "-c", RUN, root, directory, ...command], {
            user: HELPER, signal: stopped, input, most: 128 * 1024,
          });
          stopped.throwIfAborted();
          return ran;
        } finally {
          local?.removeEventListener("abort", cancel);
        }
      },
    });
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener("abort", cancel);
    await remove();
  }
}
