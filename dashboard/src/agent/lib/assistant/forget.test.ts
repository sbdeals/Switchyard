import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
/** Its computer: is it awake, what did it hear, and what runs in there. */
const box = vi.hoisted(() => ({ awake: true, startedAt: 0, busy: [] as string[], heard: [] as string[], restarts: 0, answering: false, copying: false, full: false, programs: [] as string[] }));
vi.mock("./runtime", () => ({
  isConnected: () => box.awake,
  line: () => (box.awake ? Promise.resolve({ quiet: async (session: string) => { box.heard.push(`end ${session}`); } }) : new Promise(() => {})),
  forgetSession: async (session: string) => { box.heard.push(session); return !box.busy.includes(session); },
  restartAssistant: async () => { box.restarts += 1; box.startedAt = Date.now(); },
}));
vi.mock("./engine", () => ({ leaveTalk: (id: string) => { box.heard.push(`stop ${id}`); return Promise.resolve(); }, isAnswering: () => box.answering }));
vi.mock("./coders", () => ({ forgetJobs: async () => { box.heard.push("helpers"); } }));
vi.mock("../containers", () => ({ boxState: async () => ({ startedAt: box.startedAt }) }));
vi.mock("./programs", () => ({ programs: async () => box.programs }));
vi.mock("../backup/work", () => ({ isBusy: () => box.copying }));
vi.mock("../core/db", async (original) => {
  const real = await original<typeof import("../core/db")>();
  return { ...real, leaveNoGaps() { if (box.full) throw new Error("database or disk is full"); real.leaveNoGaps(); } };
});

import { listActivity } from "../core/activity";
import { all, closeDb, run } from "../core/db";
import { changeSettings } from "../core/settings";
import { addFile } from "./added";
import { addMessage, createConversation, getConversation, setEngineRef } from "./conversations";
import { forgetConversation, forgetRest } from "./forget";
import { addMemory, memoryState, setMemoryEnabled } from "./memory";

const MINUTE = 60_000;
let data = "";
const conversation = (engine: string, text = "Hello") => {
  const { id } = createConversation();
  setEngineRef(id, engine);
  addMessage({ conversationId: id, role: "owner", content: text });
  return id;
};
const waiting = () => all<{ ref: string }>("SELECT ref FROM engine_sessions WHERE conversation_id IS NULL ORDER BY ref").map(({ ref }) => ref);
/** What a deletion does without letting anybody wait for it. */
const settled = async () => { await new Promise(setImmediate); await forgetRest(); };

beforeEach(async () => {
  // Files get the real time.
  vi.useFakeTimers({ now: Date.now() + MINUTE, toFake: ["Date"] });
  data = await mkdtemp(path.join(tmpdir(), "forget-"));
  vi.stubEnv("SWITCHYARD_DATA_DIR", data);
  vi.stubEnv("SWITCHYARD_DB", path.join(data, "switchyard.db"));
  closeDb();
  changeSettings("assistant", { on: true });
  Object.assign((globalThis as { __switchyardForget?: object }).__switchyardForget!, { now: null, restartedAt: 0 });
  Object.assign(box, { awake: true, startedAt: Date.now() - 60 * MINUTE, busy: [], heard: [], restarts: 0, answering: false, copying: false, full: false, programs: [] });
});
afterEach(async () => { closeDb(); vi.useRealTimers(); vi.unstubAllEnvs(); await rm(data, { recursive: true, force: true }); });

describe("deleting a conversation", () => {
  it("removes a linked note on disk even while sharing is off, and can keep a different note by request", async () => {
    const first = conversation("first"), second = conversation("second");
    setMemoryEnabled(true);
    addMemory("notes", "quillfeather", first);
    addMemory("notes", "sparrow", second);
    setMemoryEnabled(false);
    await forgetConversation(first);
    for (const file of ["switchyard.db", "switchyard.db-wal"]) {
      expect((await readFile(path.join(data, file))).includes("quillfeather")).toBe(false);
    }
    await forgetConversation(second, true);
    closeDb();
    expect(memoryState()).toEqual({ enabled: false, memories: [{ id: expect.any(String), kind: "notes", text: "sparrow" }] });
    await settled();
  });

  it("deletes it here at once, with its files, and in the assistant's computer right after", async () => {
    for (const name of ["letter.pdf", "both.pdf", "bill.pdf"]) await addFile(name, Buffer.from(name));
    const mine = conversation("s-mine", "Read this\n[Added file: letter.pdf]\n[Added file: both.pdf]");
    const other = conversation("s-other", "And this\n[Added file: both.pdf]\n[Added file: bill.pdf]");
    await forgetConversation(mine);
    expect(getConversation(mine)).toBeNull();
    expect(getConversation(other)).not.toBeNull();
    expect((await readdir(path.join(data, "added"))).sort()).toEqual(["bill.pdf", "both.pdf"]);
    await settled();
    expect(box.heard.slice(0, 4)).toEqual([`stop ${mine}`, "end s-mine", "s-mine", "helpers"]);
    expect(box.heard).not.toContain("s-other");
  });

  it("leaves nothing of it in Switchyard's own file", async () => {
    const id = conversation("s-1", "Where did I put the quillfeather?");
    const holds = async () => (await Promise.all(["switchyard.db", "switchyard.db-wal"].map((name) => readFile(path.join(data, name))))).some((bytes) => bytes.includes("quillfeather"));
    expect(await holds()).toBe(true);
    await forgetConversation(id);
    expect(await holds()).toBe(false);
  });

  it("is done, also when the disk is too full to tidy up", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    box.full = true;
    const id = conversation("s-1");
    await forgetConversation(id);
    expect(getConversation(id)).toBeNull();
    await settled();
    expect(box.heard).toContain("s-1");
  });
});

describe("what its computer still has of it", () => {
  it("waits in the notebook while it sleeps, also when Switchyard is restarted", async () => {
    box.awake = false;
    await forgetConversation(conversation("s-1"));
    await settled();
    expect(box.heard).not.toContain("s-1");
    closeDb();
    box.awake = true;
    box.heard = [];
    await forgetRest();
    // It may still have been at work there: nobody could tell it to end.
    expect(box.heard).toEqual(["end s-1", "s-1", "helpers"]);
    box.heard = [];
    await forgetRest();
    expect(box.heard).not.toContain("s-1");
  });

  it("is asked for again when the engine was still busy with it", async () => {
    box.busy = ["s-1"];
    await forgetConversation(conversation("s-1"));
    await settled();
    box.busy = [];
    box.heard = [];
    await forgetRest();
    await forgetRest();
    expect(box.heard.filter((one) => one === "s-1")).toHaveLength(1);
  });

  it("is only out of its files after a new start, which comes when nobody has needed it for a while", async () => {
    await forgetConversation(conversation("s-1"));
    await settled();
    vi.setSystemTime(Date.now() + 5 * MINUTE);
    await forgetRest();
    expect([box.restarts, waiting()]).toEqual([0, ["s-1"]]);
    vi.setSystemTime(Date.now() + 6 * MINUTE);
    await forgetRest();
    expect(box.restarts).toBe(1);
    expect(listActivity({ limit: 1 })).toMatchObject([{ actor: { kind: "system" }, result: "done", title: expect.stringMatching(/^Restarted Friday/) }]);
    vi.setSystemTime(Date.now() + 60 * MINUTE);
    await forgetRest();
    expect([box.restarts, waiting()]).toEqual([1, []]);
  });

  it("needs no start of its own when there was one anyway", async () => {
    await forgetConversation(conversation("s-1"));
    await settled();
    vi.setSystemTime(Date.now() + MINUTE);
    box.startedAt = Date.now();
    await forgetRest();
    vi.setSystemTime(Date.now() + 60 * MINUTE);
    await forgetRest();
    expect([box.restarts, waiting()]).toEqual([0, []]);
  });

  it("never interrupts anything for that", async () => {
    const other = conversation("s-other");
    await forgetConversation(conversation("s-1"));
    await settled();
    const later = async (change: Partial<typeof box>) => {
      vi.setSystemTime(Date.now() + 60 * MINUTE);
      Object.assign(box, change);
      await forgetRest();
      Object.assign(box, { answering: false, copying: false, programs: [] });
    };
    await later({ answering: true });
    await later({ copying: true });
    await later({ programs: ["npm run dev"] });
    addMessage({ conversationId: other, role: "owner", content: "Are you there?" });
    await forgetRest();
    expect(box.restarts).toBe(0);
    await later({});
    expect(box.restarts).toBe(1);
  });

  it("goes when a planned task has begun its next run, without a new start, and with the conversation its traces go, too", async () => {
    const task = conversation("run-1");
    for (const next of ["run-2", "run-3", null]) {
      // The run is over, and the next one gets a conversation of its own in the engine.
      setEngineRef(task, null);
      await forgetRest();
      if (next) setEngineRef(task, next);
      await forgetRest();
    }
    expect(box.heard.filter((one) => one !== "helpers")).toEqual(["end run-1", "run-1", "end run-2", "run-2", "end run-3", "run-3"]);
    vi.setSystemTime(Date.now() + 60 * MINUTE);
    await forgetRest();
    expect([box.restarts, all("SELECT ref FROM engine_sessions")]).toEqual([0, [{ ref: "run-3" }]]);
    await forgetConversation(task);
    vi.setSystemTime(Date.now() + 60 * MINUTE);
    await forgetRest();
    expect(box.restarts).toBe(1);
    await forgetRest();
    expect(all("SELECT ref FROM engine_sessions")).toEqual([]);
  });

  it("isn't looked at while there is nothing to forget", async () => {
    conversation("s-1");
    vi.setSystemTime(Date.now() + 60 * MINUTE);
    await forgetRest();
    expect([box.heard.filter((one) => one !== "helpers"), box.restarts]).toEqual([[], 0]);
    run("DELETE FROM conversations");
    box.awake = false;
    await forgetRest();
    expect(box.heard).not.toContain("s-1");
  });
});
