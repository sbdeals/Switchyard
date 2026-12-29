import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const fake = vi.hoisted(() => ({ calls: [] as string[][], says: {} as Record<string, string[]>, wait: null as Promise<void> | null, before: false }));
vi.mock("./helper", async () => {
  const { listen } = await import("./told");
  return { helperRuns: async () => fake.before, runHelper: async (words: string[]) => {
    fake.calls.push(words);
    await fake.wait;
    const { heard, line } = listen();
    for (const text of fake.says[words[0]] ?? []) line(text.replaceAll(" | ", "\t"));
    return { heard, code: heard.failed ? 1 : 0 };
  } };
});
import { closeDb } from "../core/db";
import { notesNow, putNotesBack } from "./notes";

const at = (day: number) => Date.parse(`2026-12-${day}T02:00:00Z`) / 1000, id = (day: number) => `2026-12-${day}T02-00-00Z`;
const copy = (day: number, test: string | null = "ok", ...parts: string[]) => [
  `copy | ${id(day)} | night | ${at(day)} | ${at(day) + 60} | 5 | `, ...(parts.length ? parts : ["part | notes | switchyard | switchyard-data | 5 | "]), ...(test ? [`test | ${test} | ${at(day) + 90} | 0 | 0 | 1 |  | `] : []),
];
const FOLDER = "folder | 9000 | 20000 | other";
let folder: string;
const damage = () => writeFileSync(path.join(folder, "switchyard.db"), "not a database".repeat(400));

beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), "switchyard-notes-"));
  vi.stubEnv("SWITCHYARD_DB", path.join(folder, "switchyard.db"));
  vi.useFakeTimers({ now: Date.parse("2026-12-26T12:00:00Z"), toFake: ["Date"] });
  vi.spyOn(console, "error").mockImplementation(() => {});
  Object.assign((globalThis as unknown as { __switchyardNotes: object }).__switchyardNotes, { copies: null, bad: [], why: "" });
  Object.assign(fake, { calls: [], says: {}, wait: null, before: false });
  damage();
});
afterEach(() => { closeDb(); vi.unstubAllEnvs(); vi.useRealTimers(); vi.restoreAllMocks(); rmSync(folder, { recursive: true, force: true }); });

describe("Switchyard's own notes, while they are damaged", () => {
  it("come from the newest copy in which they are good", async () => {
    fake.says.list = [
      ...copy(29), ...copy(26, "failed"), ...copy(25, "ok", "part | volume | shop | shop-data | 5 | ", "missing | switchyard | switchyard-data | 0 | damaged"),
      // Something else is missing in this one.
      ...copy(24, "ok", "part | notes | switchyard | switchyard-data | 5 | ", "part | missing | shop | shop-data | 0 | damaged"), ...copy(23), FOLDER,
    ];
    expect(await notesNow(true)).toEqual({ trouble: "damaged", owner: true, busy: "", why: "", copy: { id: id(24), at: at(24) * 1000 } });
    // Nobody looks twice, and nobody but an owner learns what there is.
    await notesNow(true);
    expect(await notesNow(false)).toEqual({ trouble: "damaged", owner: false, busy: "", why: "", copy: null });
    expect(fake.calls).toEqual([["list"]]);
  });

  it("without a tested one, from the newest", async () => {
    fake.says.list = [...copy(25, null), ...copy(24, "failed"), FOLDER];
    expect((await notesNow(true)).copy?.id).toBe(id(25));
  });

  it("are put back alone, and a copy in which they are damaged as well makes room for the one before", async () => {
    fake.says = { list: [...copy(25), ...copy(24), FOLDER], notes: [`from | ${id(25)} | switchyard`, "failed | broken | switchyard.db: malformed"] };
    await notesNow(true);
    let go = () => {};
    fake.wait = new Promise((done) => { go = done; });
    expect(() => putNotesBack(id(24))).toThrow("Load this page again");
    putNotesBack(id(25));
    expect(await notesNow(true)).toMatchObject({ busy: "Switchyard's own notes are being put back.", why: "" });
    expect(() => putNotesBack(id(25))).toThrow(/being put back/);
    go();
    await vi.waitFor(async () => expect(await notesNow(true)).toMatchObject({ busy: "", copy: { id: id(24) }, why: "This copy is damaged. Nothing was changed. Take another one." }));
    expect(fake.calls).toEqual([["list"], ["notes", id(25)]]);
  });

  it("are back, but Switchyard couldn't start anew", async () => {
    fake.says = { list: [...copy(25), FOLDER], notes: [`from | ${id(25)} | switchyard`, "problem | switchyard |  |  | no such container", "back | switchyard"] };
    await notesNow(true);
    putNotesBack(id(25));
    await vi.waitFor(async () => expect((await notesNow(true)).why).toBe("The notes are back, but Switchyard couldn't start itself again. Type docker restart switchyard in a terminal on the computer it runs on, on Linux with sudo in front."));
  });

  it("says why nobody can look, and looks again", async () => {
    fake.says.list = ["failed | gone"];
    expect(await notesNow(true)).toMatchObject({ copy: null, why: "The folder with the copies is empty. Is its disk plugged in? Nothing was changed." });
    fake.says.list = [...copy(25), FOLDER];
    expect(await notesNow(true)).toMatchObject({ copy: { id: id(25) }, why: "" });
  });

  it("nobody hears that there is no copy before somebody has looked", async () => {
    fake.says.list = [...copy(25), FOLDER];
    let go = () => {};
    fake.wait = new Promise((done) => { go = done; });
    const both = Promise.all([notesNow(true), notesNow(true)]);
    go();
    expect((await both).map(({ copy }) => copy?.id)).toEqual([id(25), id(25)]);
    expect(fake.calls).toEqual([["list"]]);
  });

  it("wait for what was going on before Switchyard started: that may bring them back, too", async () => {
    fake.before = true;
    fake.says.list = [...copy(25), FOLDER];
    expect(await notesNow(true)).toMatchObject({ busy: "Something is still being copied or put back.", why: "", copy: null });
    expect(fake.calls).toEqual([]);
    fake.before = false;
    expect(await notesNow(true)).toMatchObject({ busy: "", copy: { id: id(25) } });
  });

  it("nobody touches them when they are good", async () => {
    rmSync(path.join(folder, "switchyard.db"));
    expect(await notesNow(true)).toEqual({ trouble: null, owner: true, busy: "", why: "", copy: null });
    expect(() => putNotesBack(id(25))).toThrow("Load this page again");
    expect(fake.calls).toEqual([]);
  });
});
