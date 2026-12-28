/**
 * Live terminals: a program in one of our boxes or in an app, which a page shows
 * and types into. It goes on while nobody looks, so that a long job survives a
 * closed laptop. Whoever may open one is up to the caller.
 */
import "server-only";
import type { Duplex } from "node:stream";
import Docker from "dockerode";
import { isMissingShell } from "../console-exec";
import { endPrograms, programsWith } from "./end-programs";
import { newId } from "./ids";
import { Refusal } from "./route";

const docker = new Docker({ socketPath: process.env.DOCKER_SOCKET ?? "/var/run/docker.sock" });

const MOST = 8;
/** What a page that comes later still gets to see. */
const KEEP = 400_000;
/** More than anybody can read. A program that writes for ever would keep this computer busy with nothing else. */
const MOST_A_SECOND = 1_000_000;
const PIECE = 64_000;
const HEARTBEAT_MS = 20_000;
const LOOK_AGAIN_MS = 500;
/** How long it goes on without anybody looking, and how long its last words can be read after it ended. */
const ALONE_MS = 12 * 3_600_000;
const REMEMBER_MS = 10 * 60_000;

export interface Shell {
  container: string;
  command: string[];
  user?: string;
  folder?: string;
  env?: Record<string, string>;
}

export interface Terminal {
  readonly id: string;
  /** The same key and the same person: the same terminal. */
  readonly key: string;
  readonly who: string;
  /** The app it is in, or null for the assistant's computer. */
  readonly app: string | null;
  ended: boolean;
  code: number | null;
  /** When it was last asked whether this person may be in there. */
  allowedAt: number;
}

interface Open extends Terminal {
  shell: Shell;
  run: Docker.Exec;
  line: Duplex;
  kept: Buffer;
  /** How many bytes it wrote in all. `kept` is the end of them. */
  written: number;
  /** How far some page has got it. What the program asked its terminal before that has had its answer. */
  shown: number;
  lookers: number;
  lookedAt: number;
  /** Called when there is something new. */
  waiting: Set<() => void>;
  /** One size after the other: otherwise an earlier one could arrive last and stay. */
  sized: Promise<unknown>;
  rest?: NodeJS.Timeout;
}

/** `coming`: those of `opening` that have their place already. */
interface State { open: Map<string, Open>; opening: Map<string, Promise<Open>>; coming: Set<string>; cleaned: Map<string, Promise<void>> }
const g = globalThis as unknown as { __switchyardTerminals?: State };
const { open, opening, coming, cleaned } = (g.__switchyardTerminals ??= { open: new Map(), opening: new Map(), coming: new Set(), cleaned: new Map() });

/** Everything that is started in a terminal carries its name (see end-programs.ts). */
const NAME = "SWITCHYARD_TERMINAL";

/** Before the first one of this Switchyard: whatever is in there belonged to an earlier one, and nobody can get to it. Each user only sees programs of their own. */
function clean({ container, user }: Shell): Promise<void> {
  const place = `${container} ${user ?? ""}`;
  const done = cleaned.get(place) ?? endPrograms({ container, user, name: NAME }).catch(() => {});
  cleaned.set(place, done);
  return done;
}

const ring = (terminal: Open) => { for (const wake of terminal.waiting) wake(); };

function hear(terminal: Open): void {
  const { line, run } = terminal;
  let second = 0;
  let heard = 0;
  line.on("data", (bytes: Buffer) => {
    terminal.kept = Buffer.concat([terminal.kept, bytes]).subarray(-KEEP);
    terminal.written += bytes.length;
    ring(terminal);
    const now = Date.now();
    if (now - second >= 1000) { second = now; heard = 0; }
    if ((heard += bytes.length) > MOST_A_SECOND) {
      line.pause();
      setTimeout(() => line.resume(), second + 1000 - now).unref();
    }
  });
  let over = false;
  const end = async () => {
    if (over) return;
    over = true;
    terminal.code = await run.inspect().then(({ ExitCode }) => ExitCode ?? null, () => null);
    terminal.ended = true;
    ring(terminal);
    if (!terminal.lookers && open.has(terminal.id)) rest(terminal);
  };
  line.on("end", end).on("close", end).on("error", end);
}

/** Nobody looks any more. */
function rest(terminal: Open): void {
  terminal.lookedAt = Date.now();
  clearTimeout(terminal.rest);
  terminal.rest = setTimeout(() => void closeTerminal(terminal.id), terminal.ended ? REMEMBER_MS : ALONE_MS).unref();
}

interface Wanted extends Shell, Pick<Terminal, "key" | "who" | "app"> { cols: number; rows: number }
const nameOf = ({ who, key }: Pick<Terminal, "who" | "key">) => `${who}\n${key}`;

async function begin({ key, who, app, cols, rows, ...shell }: Wanted): Promise<Open> {
  await clean(shell);
  const id = newId("term");
  const { container, command, user, folder, env = {} } = shell;
  const all = { TERM: "xterm-256color", COLORTERM: "truecolor", ...env, [NAME]: id };
  const run = await docker.getContainer(container).exec({
    Cmd: command, Env: Object.entries(all).map(([name, value]) => `${name}=${value}`),
    AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: true, ConsoleSize: [rows, cols],
    ...(user ? { User: user } : {}), ...(folder ? { WorkingDir: folder } : {}),
  });
  const line = await run.start({ hijack: true, stdin: true, Tty: true });
  const terminal: Open = {
    id, key, who, app, shell, run, line, kept: Buffer.alloc(0), written: 0, shown: 0, ended: false, code: null, allowedAt: Date.now(), lookers: 0, lookedAt: Date.now(), waiting: new Set(), sized: Promise.resolve(),
  };
  open.set(id, terminal);
  coming.delete(nameOf(terminal));
  hear(terminal);
  rest(terminal);
  resizeTerminal(id, cols, rows);
  return terminal;
}

/** Nobody misses it: only its shell is there, waiting for the next command. */
async function isIdle({ id, shell: { container, user } }: Open): Promise<boolean> {
  const look = () => programsWith({ container, user, name: NAME, id }).catch(() => "");
  const first = await look();
  if (!/^\d+ \((?:ba|da|a|z|k|fi)?sh\) .*$/.test(first)) return false;
  // A shell is alone between two commands of a loop, too. A moment later it has used something then.
  await new Promise((resolve) => { setTimeout(resolve, LOOK_AGAIN_MS); });
  return await look() === first;
}

/** What was started in a terminal goes on when its window is closed. So only one that has ended makes room, or a shell in which nothing runs. */
async function makeRoom(name: string): Promise<void> {
  while (open.size + coming.size >= MOST) {
    const alone = [...open.values()].filter(({ lookers }) => !lookers).sort((a, b) => a.lookedAt - b.lookedAt);
    let one = alone.find(({ ended }) => ended);
    for (let i = 0; !one && i < alone.length; i++) if (await isIdle(alone[i])) one = alone[i];
    if (!one) throw new Refusal(`${MOST} terminals are in use already. End one of them first: open it again, stop what runs in it, and type exit.`, 409);
    if (!one.lookers) await closeTerminal(one.id);
  }
  coming.add(name);
}

/** Opens one, or finds the one that this person has open there already. */
export async function openTerminal(wanted: Wanted): Promise<{ id: string; isNew: boolean }> {
  const { key, who, cols, rows } = wanted;
  const same = [...open.values()].find((one) => one.key === key && one.who === who && !one.ended);
  if (same) {
    // What fills the whole screen is drawn again only when the size changes, and the page sends the real one next.
    resizeTerminal(same.id, cols, rows - 1);
    return { id: same.id, isNew: false };
  }
  const name = nameOf(wanted);
  const already = opening.get(name);
  if (already) return { id: (await already).id, isNew: false };
  const mine = makeRoom(name).then(() => begin(wanted)).finally(() => { opening.delete(name); coming.delete(name); });
  opening.set(name, mine);
  try {
    const terminal = await mine;
    await firstWords(terminal);
    return { id: terminal.id, isNew: true };
  } catch (error) {
    if (error instanceof Refusal) throw error;
    const { statusCode, message } = error as { statusCode?: number; message: string };
    if (isMissingShell(message, null)) throw new Refusal(NO_SHELL, 409);
    if (statusCode === 404 || statusCode === 409) throw new Refusal("It isn't running, so there is nothing to open a terminal in. Start it first.", 409);
    throw error;
  }
}

const NO_SHELL = "This app has no shell inside, so it can't have a live terminal. A single command may still work.";

/** Docker says that a program isn't there by writing it on the screen. */
async function firstWords(terminal: Open): Promise<void> {
  if (!terminal.ended && !terminal.written) await news(terminal, AbortSignal.timeout(500));
  if (!terminal.written || !terminal.kept.toString("latin1").includes("exec failed")) return;
  if (!terminal.ended) await news(terminal, AbortSignal.timeout(500));
  if (!terminal.ended || !isMissingShell(terminal.kept.toString("utf8"), terminal.code)) return;
  await closeTerminal(terminal.id);
  throw new Refusal(NO_SHELL, 409);
}

const news = (terminal: Open, signal: AbortSignal): Promise<void> => new Promise((resolve) => {
  const wake = () => { terminal.waiting.delete(wake); signal.removeEventListener("abort", wake); resolve(); };
  if (signal.aborted) return wake();
  terminal.waiting.add(wake);
  signal.addEventListener("abort", wake, { once: true });
});

export type Piece =
  /**
   * `from`: where in everything it wrote these bytes begin. More than asked for means that something is missing before them.
   * `again`: a page has had them before.
   */
  | { kind: "text"; from: number; bytes: Buffer; again?: true }
  | { kind: "end"; code: number | null }
  | { kind: "quiet" };

/** What it wrote from there on, and then everything as it comes. A slow reader misses the middle, never the end. */
export async function* followTerminal(id: string, from: number, signal: AbortSignal): AsyncGenerator<Piece, void> {
  const terminal = open.get(id);
  if (!terminal) return;
  let at = Math.min(Math.max(0, from), terminal.written);
  terminal.lookers++;
  clearTimeout(terminal.rest);
  try {
    while (!signal.aborted) {
      const first = terminal.written - terminal.kept.length;
      if (at < terminal.written) {
        if (at < first) {
          // Not in the middle of a line, a letter or a colour.
          at = first + terminal.kept.indexOf("\n") + 1;
        }
        const again = at < terminal.shown;
        const bytes = terminal.kept.subarray(at - first, Math.min(at + PIECE, again ? terminal.shown : Infinity) - first);
        const from = at;
        at += bytes.length;
        terminal.shown = Math.max(terminal.shown, at);
        yield { kind: "text", from, bytes, ...(again ? { again } : {}) };
      } else if (terminal.ended) {
        yield { kind: "end", code: terminal.code };
        return;
      } else {
        const before = terminal.written;
        const pause = AbortSignal.any([signal, AbortSignal.timeout(HEARTBEAT_MS)]);
        await news(terminal, pause);
        if (terminal.written === before && !terminal.ended && !signal.aborted) yield { kind: "quiet" };
      }
    }
  } finally {
    if (--terminal.lookers === 0 && open.has(id)) rest(terminal);
  }
}

export function typeInto(id: string, text: string): void {
  const terminal = open.get(id);
  if (terminal && !terminal.ended) terminal.line.write(text);
}

const between = (least: number, value: number, most: number) => Math.min(most, Math.max(least, Math.round(value) || least));

export function resizeTerminal(id: string, cols: number, rows: number): void {
  const terminal = open.get(id);
  if (!terminal || terminal.ended) return;
  const size = { w: between(20, cols, 500), h: between(5, rows, 300) };
  terminal.sized = terminal.sized.then(() => terminal.run.resize(size)).catch(() => {});
}

/** The terminal with this id, if it is this person's. */
export function terminalFor(id: string, who: string): Terminal | null {
  const terminal = open.get(id);
  return terminal?.who === who ? terminal : null;
}

export async function closeTerminal(id: string): Promise<void> {
  const terminal = open.get(id);
  if (!terminal) return;
  open.delete(id);
  clearTimeout(terminal.rest);
  const running = !terminal.ended;
  terminal.ended = true;
  ring(terminal);
  // The container may be gone by now, and its programs with it.
  if (running) await endPrograms({ container: terminal.shell.container, user: terminal.shell.user, name: NAME, id }).catch(() => {});
  terminal.line.destroy();
}
