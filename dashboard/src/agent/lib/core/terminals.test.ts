import { PassThrough, type Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const PROMPT = "$ ";

/** A pretend program in a container: what it was told, and a way to let it say something. */
class Program {
  readonly heard: string[] = [];
  readonly sizes: { h: number; w: number }[] = [];
  readonly line = new PassThrough() as PassThrough & { write: Duplex["write"] };
  code: number | null = null;
  constructor(readonly container: string, readonly options: { Cmd: string[]; Env?: string[]; User?: string; WorkingDir?: string; Tty?: boolean }) {
    this.line.write = ((text: string | Buffer) => { this.heard.push(String(text)); return true; }) as never;
  }
  say(text: string | Buffer) { this.line.push(text); }
  end(code: number) { this.code = code; this.line.push(null); }
  start = async () => this.line;
  resize = async (size: { h: number; w: number }) => { this.sizes.push(size); };
  inspect = async () => ({ ExitCode: this.code, Running: this.code === null });
}

const programs: Program[] = [];
let refuse: Error | null = null;
/** What runs in each terminal, by its id. Where it doesn't say, only its shell. Null: nobody can find out. */
const inside = new Map<string, string[] | null>();
/** Those whose shell works on something of its own, and how often anybody looked. */
const busy = new Set<string>();
let looks = 0;
const framed = (text: string) => Buffer.concat([Buffer.from([1, 0, 0, 0, 0, 0, 0, text.length]), Buffer.from(text)]);
vi.mock("server-only", () => ({}));
vi.mock("dockerode", () => ({
  default: class {
    getContainer = (name: string) => ({
      exec: async (options: Program["options"]) => {
        if (refuse) throw refuse;
        const program = new Program(name, options);
        programs.push(program);
        // The ones that look for others, or end them, are no terminals: they are over at once.
        const id = options.Cmd.at(-1)!;
        const seen = options.Cmd[2]?.includes("/stat") ? inside.has(id) ? inside.get(id) : ["bash"] : [];
        if (options.Tty) program.say(PROMPT);
        else if (seen?.length) program.say(framed(seen.map((name, i) => `${i + 7} (${name}) S 1 7 ${busy.has(id) ? ++looks : 0}\n`).join("")));
        if (!options.Tty) queueMicrotask(() => program.end(seen === null ? 1 : 0));
        return program;
      },
    });
  },
}));

const { openTerminal, followTerminal, typeInto, resizeTerminal, closeTerminal, terminalFor } = await import("./terminals");

const shell = { container: "switchyard-assistant", app: null, command: ["bash"], user: "10000", folder: "/opt/data", env: { HOME: "/opt/data/home" } };
const terminals = () => programs.filter(({ options }) => options.Tty);
const enders = (container: string) => programs.filter((program) => !program.options.Tty && program.container === container);
const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });

type Piece = Awaited<ReturnType<ReturnType<typeof followTerminal>["next"]>>["value"];
/** Everything that a page which looks from there on is told, until nothing comes any more. */
async function shown(id: string, from = 0): Promise<{ text: string; at: number; from: number | null; ended: number | null | undefined }> {
  const stop = new AbortController();
  const seen = { text: "", at: from, from: null as number | null, ended: undefined as number | null | undefined };
  const pieces = followTerminal(id, from, stop.signal);
  const timer = setTimeout(() => stop.abort(), 30);
  for await (const piece of pieces as AsyncIterable<NonNullable<Piece>>) {
    if (piece.kind === "text") { seen.from ??= piece.from; seen.text += piece.bytes.toString("utf8"); seen.at = piece.from + piece.bytes.length; }
    if (piece.kind === "end") seen.ended = piece.code;
  }
  clearTimeout(timer);
  return seen;
}

beforeEach(() => { programs.length = 0; refuse = null; inside.clear(); busy.clear(); });
afterEach(async () => {
  for (const { options } of terminals()) await closeTerminal(options.Env!.at(-1)!.replace("SWITCHYARD_TERMINAL=", ""));
  vi.useRealTimers();
});

describe("a terminal", () => {
  it("ends up with the last size, also when Docker is slow with the one before", async () => {
    const { id } = await openTerminal({ ...shell, key: "assistant:shell", who: "sam", cols: 100, rows: 30 });
    const [program] = terminals();
    const { resize } = program;
    program.resize = async (size) => {
      if (size.w === 110) await new Promise((resolve) => { setTimeout(resolve, 20); });
      await resize(size);
    };
    resizeTerminal(id, 110, 40);
    resizeTerminal(id, 120, 40);
    await vi.waitFor(() => expect(program.sizes).toHaveLength(3));
    expect(program.sizes.map(({ w }) => w)).toEqual([100, 110, 120]);
  });

  it("is a real one: with a size, colours, a user, a folder, and everything that is typed", async () => {
    const { id } = await openTerminal({ ...shell, key: "assistant:shell", who: "sam", cols: 100, rows: 30 });
    const [program] = terminals();
    expect(program.container).toBe("switchyard-assistant");
    expect(program.options).toMatchObject({ Cmd: ["bash"], User: "10000", WorkingDir: "/opt/data", Tty: true, AttachStdin: true, AttachStdout: true, AttachStderr: true });
    expect(program.options.Env).toEqual(expect.arrayContaining(["TERM=xterm-256color", "HOME=/opt/data/home", `SWITCHYARD_TERMINAL=${id}`]));
    expect(program.sizes).toEqual([{ w: 100, h: 30 }]);
    typeInto(id, "ls\r");
    resizeTerminal(id, 120, 40);
    await settle();
    expect(program.heard).toEqual(["ls\r"]);
    expect(program.sizes.at(-1)).toEqual({ w: 120, h: 40 });
    program.say("a b\r\n");
    expect(await shown(id)).toMatchObject({ text: "$ a b\r\n", at: 7, ended: undefined });
  });

  it("goes on while nobody looks, and shows what was missed", async () => {
    const { id } = await openTerminal({ ...shell, key: "a", who: "sam", cols: 80, rows: 24 });
    terminals()[0].say("one ");
    expect(await shown(id)).toMatchObject({ text: "$ one ", at: 6 });
    terminals()[0].say("two");
    await settle();
    expect(await shown(id, 6)).toMatchObject({ text: "two", from: 6, at: 9 });
    expect(await shown(id, 0)).toMatchObject({ text: "$ one two" });
  });

  it("is the same one when the page is loaded again, but never somebody else's", async () => {
    const first = await openTerminal({ ...shell, key: "a", who: "sam", cols: 80, rows: 24 });
    const again = await openTerminal({ ...shell, key: "a", who: "sam", cols: 90, rows: 24 });
    const theirs = await openTerminal({ ...shell, key: "a", who: "kim", cols: 80, rows: 24 });
    const other = await openTerminal({ ...shell, key: "b", who: "sam", cols: 80, rows: 24 });
    expect(again.id).toBe(first.id);
    expect(new Set([first.id, theirs.id, other.id]).size).toBe(3);
    expect(terminals()).toHaveLength(3);
    expect(terminalFor(first.id, "sam")).not.toBeNull();
    expect(terminalFor(first.id, "kim")).toBeNull();
    expect(terminalFor("term_unknown", "sam")).toBeNull();
    // A program that fills the screen draws it again only when the size changes.
    expect(terminals()[0].sizes).toEqual([{ w: 80, h: 24 }, { w: 90, h: 23 }]);
  });

  it("says what a page has seen before: whatever the program asked there has its answer already", async () => {
    const { id } = await openTerminal({ ...shell, key: "a", who: "sam", cols: 80, rows: 24 });
    const pieces = async (from: number) => {
      const stop = new AbortController();
      const all: [string, boolean][] = [];
      setTimeout(() => stop.abort(), 30);
      for await (const piece of followTerminal(id, from, stop.signal)) if (piece.kind === "text") all.push([piece.bytes.toString(), piece.again ?? false]);
      return all;
    };
    expect(await pieces(0)).toEqual([["$ ", false]]);
    terminals()[0].say("vim asks: where are you?");
    await settle();
    // The same page goes on, and a second one begins at the front.
    expect(await pieces(2)).toEqual([["vim asks: where are you?", false]]);
    terminals()[0].say(" and again?");
    await settle();
    expect(await pieces(0)).toEqual([["$ vim asks: where are you?", true], [" and again?", false]]);
    expect(await pieces(0)).toEqual([["$ vim asks: where are you? and again?", true]]);
  });

  it("opened twice at the same moment is one", async () => {
    const [a, b] = await Promise.all([1, 2].map(() => openTerminal({ ...shell, key: "a", who: "sam", cols: 80, rows: 24 })));
    expect(a.id).toBe(b.id);
    expect(terminals()).toHaveLength(1);
  });

  it("says how it ended, also to somebody who looks later, and then a new one begins", async () => {
    const { id } = await openTerminal({ ...shell, key: "a", who: "sam", cols: 80, rows: 24 });
    terminals()[0].say("bye");
    terminals()[0].end(3);
    await settle();
    expect(await shown(id)).toMatchObject({ text: "$ bye", ended: 3 });
    typeInto(id, "is anybody there?");
    expect(terminals()[0].heard).toEqual([]);
    const next = await openTerminal({ ...shell, key: "a", who: "sam", cols: 80, rows: 24 });
    expect(next.id).not.toBe(id);
  });

  it("keeps a lot, but not everything, and leaves out half a line at the cut", async () => {
    const { id } = await openTerminal({ ...shell, key: "a", who: "sam", cols: 80, rows: 24 });
    for (let i = 0; i < 60; i++) terminals()[0].say(`${String(i).padStart(2, "0")}${"x".repeat(9_996)}\r\n`);
    await settle();
    const seen = await shown(id);
    expect(seen.text.length).toBeLessThan(420_000);
    expect(seen.text.length).toBeGreaterThan(380_000);
    expect(seen.text).toMatch(/^\d\dx/);
    expect(seen.at).toBe(600_002);
    expect(seen.from).toBe(600_002 - seen.text.length);
  });

  it("doesn't let a program that never stops writing take all of the computer's time", async () => {
    const { id } = await openTerminal({ ...shell, key: "a", who: "sam", cols: 80, rows: 24 });
    const { line } = terminals()[0];
    for (let i = 0; i < 40; i++) line.push(Buffer.alloc(65_536, "y"));
    await settle();
    expect(line.isPaused()).toBe(true);
    expect((await shown(id)).at).toBeLessThan(1_300_000);
    await new Promise((resolve) => { setTimeout(resolve, 1_100); });
    expect((await shown(id)).at).toBeGreaterThan(1_300_000);
  });

  it("closed means that its programs end, but not those of the other terminals in there", async () => {
    const a = await openTerminal({ ...shell, key: "a", who: "sam", cols: 80, rows: 24 });
    const b = await openTerminal({ ...shell, key: "b", who: "sam", cols: 80, rows: 24 });
    await closeTerminal(a.id);
    expect(enders("switchyard-assistant").at(-1)!.options).toMatchObject({ User: "10000", Cmd: ["sh", "-c", expect.any(String), "sh", "SWITCHYARD_TERMINAL", "HUP", a.id] });
    expect(terminalFor(a.id, "sam")).toBeNull();
    expect(terminalFor(b.id, "sam")).not.toBeNull();
  });

  it("first ends what a Switchyard before it left behind, once, and never something of its own", async () => {
    await Promise.all(["a", "b"].map((key) => openTerminal({ ...shell, container: "shop", key, who: "sam", cols: 80, rows: 24 })));
    expect(programs.map(({ options }) => options.Tty ?? options.Cmd.at(-1))).toEqual(["", true, true]);
    // Somebody else in there sees only programs of their own.
    programs.length = 0;
    for (const key of ["c", "d"]) await openTerminal({ ...shell, container: "shop", user: "10001", key, who: "sam", cols: 80, rows: 24 });
    expect(programs.map(({ options }) => `${options.User} ${options.Tty ?? "ends"}`)).toEqual(["10001 ends", "10001 true", "10001 true"]);
  });

  it("somebody who looks while it is closed is told", async () => {
    const { id } = await openTerminal({ ...shell, key: "a", who: "sam", cols: 80, rows: 24 });
    const seen = shown(id);
    await closeTerminal(id);
    expect(await seen).toMatchObject({ ended: null });
  });

  describe("when eight are open", () => {
    const eight = async () => {
      const ids: string[] = [];
      for (let i = 0; i < 8; i++) { ids.push((await openTerminal({ ...shell, key: `k${i}`, who: "sam", cols: 80, rows: 24 })).id); await settle(); }
      return ids;
    };
    const another = (key: string) => openTerminal({ ...shell, key, who: "kim", cols: 80, rows: 24 });
    const gone = (ids: string[]) => ids.flatMap((id, i) => (terminalFor(id, "sam") ? [] : [i]));

    it("makes room with what is over, then with a shell in which nothing runs, the longest unused first", async () => {
      const ids = await eight();
      inside.set(ids[0], ["bash", "python3"]);
      for (const i of [5, 3]) { terminals()[i].end(0); await settle(); }
      await another("ninth");
      expect(gone(ids)).toEqual([5]);
      await another("tenth");
      expect(gone(ids)).toEqual([3, 5]);
      await another("eleventh");
      expect(gone(ids)).toEqual([1, 3, 5]);
    });

    it("never ends what runs in one, and says how to make room", async () => {
      const ids = await eight();
      ids.forEach((id, i) => inside.set(id, [["bash", "sleep"], ["claude"], ["sh", "sh"], ["node"], null, ["bash", "bash", "make"], ["ssh"], []][i]));
      await expect(another("ninth")).rejects.toThrow("8 terminals are in use already. End one of them first: open it again, stop what runs in it, and type exit.");
      expect(gone(ids)).toEqual([]);
      expect(programs.filter(({ options }) => options.Cmd.includes("HUP") && ids.includes(options.Cmd.at(-1)!))).toEqual([]);
      // Whoever did that gets one.
      terminals()[3].end(0);
      await settle();
      await another("ninth");
      expect(gone(ids)).toEqual([3]);
    });

    it("isn't misled by a loop between two of its commands, when only its shell is there", async () => {
      const ids = await eight();
      ids.forEach((id, i) => { if (i < 2) busy.add(id); else if (i < 7) inside.set(id, ["bash", "make"]); });
      await another("ninth");
      expect(gone(ids)).toEqual([7]);
      busy.add(terminals()[8].options.Env!.at(-1)!.split("=")[1]);
      await expect(another("tenth")).rejects.toThrow("8 terminals are in use already.");
    });

    it("leaves the one alone that somebody looks at", async () => {
      const ids = await eight();
      const page = followTerminal(ids[0], 0, new AbortController().signal);
      await page.next();
      await another("ninth");
      expect(gone(ids)).toEqual([1]);
      await page.return();
    });

    it("makes room for each of two that come at the same moment", async () => {
      const ids = await eight();
      const [a, b, again] = await Promise.all([another("ninth"), another("tenth"), another("ninth")]);
      expect(gone(ids)).toEqual([0, 1]);
      expect(again.id).toBe(a.id);
      expect(b.id).not.toBe(a.id);
      expect(terminals()).toHaveLength(10);
    });
  });

  it("says that there is no shell instead of showing what Docker says", async () => {
    refuse = Object.assign(new Error('OCI runtime exec failed: exec: "sh": executable file not found in $PATH'), { statusCode: 400 });
    await expect(openTerminal({ ...shell, key: "a", who: "sam", cols: 80, rows: 24 })).rejects.toThrow("no shell");
    refuse = Object.assign(new Error("No such container: x"), { statusCode: 404 });
    await expect(openTerminal({ ...shell, key: "a", who: "sam", cols: 80, rows: 24 })).rejects.toThrow("isn't running");
  });
});
