/**
 * What runs in the assistant's computer besides its engine (Hermes): whatever it
 * or one of its helpers has started, and the terminals that the owner has open.
 */
import "server-only";
import { runInBox } from "../containers";
import { endPrograms } from "../core/end-programs";
import { HELPER } from "./helper-home";
import { ASSISTANT, ASSISTANT_USER } from "./home";

export interface Program { pid: number; user: number; command: string }

const LIST = ["ps", "-ww", "-eo", "pid=,ppid=,uid=,args="];
/** The engine's own watchman, for what is left when it dies. */
const WATCHMAN = "sh /opt/hermes/hermes_cli/process_supervisor.sh ";

export async function programs(): Promise<Program[]> {
  const { out } = await runInBox(ASSISTANT, LIST, { user: String(ASSISTANT_USER), signal: AbortSignal.timeout(10_000) });
  const all = out.split("\n").flatMap((line) => {
    const [, pid, parent, user, command] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line) ?? [];
    return pid ? [{ pid: Number(pid), parent: Number(parent), user: Number(user), command }] : [];
  });
  // Whatever has lost its parent becomes a child of the first program, too, but the engine was there before all others.
  const engine = Math.min(...all.filter(({ parent }) => parent === 1).map(({ pid }) => pid));
  const isEngine = ({ pid, parent, command }: (typeof all)[number]) => pid === 1 || pid === engine || (parent === engine && command.startsWith(WATCHMAN));
  // Only Docker starts something without a parent.
  const isThis = ({ parent, command }: (typeof all)[number]) => parent === 0 && command === LIST.join(" ");
  return all.filter((one) => !isEngine(one) && !isThis(one)).map(({ pid, user, command }) => ({ pid, user, command }));
}

/** What goes on there under one name: a job of a helper, a terminal, or everything that the assistant began in one conversation. */
export interface Work {
  kind: "job" | "terminal" | "talk" | "unknown";
  /** Of the job, of the terminal, or the engine's name for the conversation. Without a name, the number of the program. */
  id: string;
  user: string;
  /** The one of its programs that has written most, like "dd", and the folder it works in. */
  program: string;
  folder: string;
  /** How much was written since the first of them was started, whether it is still on the disk or not. */
  written: number;
  since: number;
  /** The biggest file that is being written right now. */
  file: { path: string; bytes: number } | null;
}

/** The variables that hold the name (see end-programs.ts). The last one is the engine's own, and also what its helpers start carries it. */
const NAMES = { job: "SWITCHYARD_JOB", terminal: "SWITCHYARD_TERMINAL", talk: "HERMES_SESSION_CHAT_ID" };

/** The system counts for each program what it has written, together with those that it has started and that have ended. */
const LOOK = `
import glob, json, os, stat, sys, time
ticks = os.sysconf("SC_CLK_TCK")
with open("/proc/uptime") as file:
    start = time.time() - float(file.read().split()[0])
for place in glob.glob("/proc/[0-9]*"):
    def read(name):
        with open(f"{place}/{name}", errors="replace") as file:
            return file.read()
    try:
        io = dict(line.split(": ") for line in read("io").splitlines())
        name, rest = read("stat").split("(", 1)[1].rsplit(")", 1)
        env = dict(one.split("=", 1) for one in read("environ").split("\\0") if "=" in one)
        files = []
        for one in glob.glob(f"{place}/fd/*"):
            held = os.stat(one)
            flags = int(read(f"fdinfo/{os.path.basename(one)}").split("flags:")[1].split()[0], 8)
            if stat.S_ISREG(held.st_mode) and flags & os.O_ACCMODE:
                files.append((held.st_blocks * 512, os.readlink(one)))
        print(json.dumps({
            "pid": int(os.path.basename(place)), "parent": int(rest.split()[1]), "program": name, "folder": os.readlink(f"{place}/cwd"),
            "written": int(io["write_bytes"]) - int(io["cancelled_write_bytes"]), "since": round((start + int(rest.split()[19]) / ticks) * 1000),
            "file": max(files, default=None), "names": [env.get(one) for one in sys.argv[1:]],
        }))
    except (OSError, ValueError, IndexError):
        pass  # It has just ended.
`;
interface Seen { pid: number; parent: number; program: string; folder: string; written: number; since: number; file: [number, string] | null; names: (string | null)[] }

/** Everything there that isn't the engine. Each user can only look at programs of their own. */
export async function atWork(): Promise<Work[]> {
  const all = (await Promise.all([String(ASSISTANT_USER), HELPER].map(async (user) => {
    const { out } = await runInBox(ASSISTANT, ["python3", "-I", "-c", LOOK, ...Object.values(NAMES)], { user, signal: AbortSignal.timeout(10_000) });
    return out.split("\n").filter(Boolean).map((line) => ({ user, ...JSON.parse(line) as Seen }));
  }))).flat();
  // They have written what everybody before them has.
  const engine = Math.min(...all.filter(({ parent }) => parent === 1).map(({ pid }) => pid));
  const works = new Map<string, Work & { most: number }>();
  for (const { user, pid, program, folder, written, since, file, names } of all) {
    if (pid === 1 || pid === engine) continue;
    const which = names.findIndex(Boolean);
    const kind = (Object.keys(NAMES) as Work["kind"][])[which] ?? "unknown";
    const id = names[which] ?? String(pid);
    const work = works.get(`${kind} ${id}`) ?? { kind, id, user, program, folder, written: 0, since, file: null, most: -1 };
    works.set(`${kind} ${id}`, work);
    work.written += written;
    work.since = Math.min(work.since, since);
    if (written > work.most) Object.assign(work, { program, folder, most: written });
    if (file && file[0] > (work.file?.bytes ?? 0)) work.file = { bytes: file[0], path: file[1] };
  }
  return [...works.values()].map(({ kind, id, user, program, folder, written, since, file }) => ({ kind, id, user, program, folder, written, since, file }));
}

/** At once, without asking it. Says whether nothing of it is left. */
export async function endWork({ kind, id, user }: Work): Promise<boolean> {
  for (let tries = 0; tries < 5; tries += 1) {
    if (kind === "unknown") await runInBox(ASSISTANT, ["sh", "-c", 'kill -KILL "$1"', "sh", id], { user, signal: AbortSignal.timeout(10_000) });
    else await endPrograms({ container: ASSISTANT, user, name: NAMES[kind], id, signal: "KILL" });
    // One of them may have started another one meanwhile.
    if (!(await atWork()).some((one) => one.kind === kind && one.id === id)) return true;
  }
  return false;
}
