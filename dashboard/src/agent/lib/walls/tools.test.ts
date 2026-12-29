import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Job } from "../core/types";
import type { ProjectWall } from "./types";

vi.mock("server-only", () => ({}));
const own = vi.hoisted(() => ({ walls: [] as ProjectWall[], end: null as Partial<Job> | null, finish: (() => {}) as () => void, isSlow: false, loses: {} as Record<string, string> }));
vi.mock("../gateway/workspace", () => ({
  findProject: async (words: string) => (words === "Shop" ? { projectId: "shop", name: "Shop", environmentId: "e" } : null),
}));
vi.mock("./state", () => ({ readWalls: async () => own.walls }));
vi.mock("./move", () => ({
  moveProject: vi.fn(async () => ({ id: "j" })),
  planMove: async () => ({ name: "Shop", lines: ["Its apps go on reaching each other."], loses: own.loses, time: "It takes about a minute." }),
}));
vi.mock("../core/jobs", () => ({
  listJobs: () => [{ id: "j", note: "Moving Web" }],
  jobEnd: () => new Promise((resolve) => { own.finish = () => resolve(own.end); if (!own.isSlow) own.finish(); }),
}));

import type { ToolContext } from "../gateway/types";
import { moveProject } from "./move";
import { wallsTools } from "./tools";

const [tool] = wallsTools;
const actor = { kind: "assistant", name: "Friday" } as const;
const context = { actor, signal: new AbortController().signal, note: vi.fn(), later: vi.fn(), fields: {} } satisfies ToolContext;
const wall = (extra: Partial<ProjectWall> = {}): ProjectWall => ({ id: "shop", name: "Shop", state: "open", apps: 2, joins: false, outside: ["Web", "Database"], gaps: [], doors: [], ...extra });
const plan = (walled: boolean) => tool.plan!({ project: "Shop", walled }, context);
const run = (walled: boolean) => tool.run({ project: "Shop", walled }, context);

beforeEach(() => { vi.clearAllMocks(); vi.useFakeTimers(); Object.assign(own, { walls: [wall()], end: { state: "done" }, isSlow: false, loses: {} }); });
afterEach(() => vi.useRealTimers());

describe("an assistant and a wall", () => {
  it("may put one up, and asks before it takes one down", async () => {
    expect(await plan(true)).toMatchObject({ title: "Put a wall around “Shop”", risk: "change", target: { kind: "project", id: "shop" }, lines: ["Its apps go on reaching each other.", "It takes about a minute."] });
    own.walls = [wall({ state: "walled", outside: [] })];
    expect(await plan(false)).toMatchObject({ risk: "danger", verb: "Take it down" });
  });

  it("always asks when an app loses something by that", async () => {
    const { stamp } = await plan(true);
    own.loses = { web: "What Web has saved in /srv/orders.txt gets lost." };
    const card = await plan(true);
    expect(card).toMatchObject({ risk: "danger", final: true, why: expect.stringContaining("Nobody can bring back what gets lost."), lines: ["Its apps go on reaching each other.", own.loses.web, "It takes about a minute."] });
    expect(card.stamp).not.toBe(stamp);
    // Web goes on writing while they think about it.
    own.loses = { web: "What Web has saved in /srv/orders.txt and /srv/mails.txt gets lost." };
    expect((await plan(true)).stamp).toBe(card.stamp);
    // Nobody was asked about this one.
    own.loses = { database: "What Database has saved in /notes gets lost." };
    expect((await plan(true)).stamp).not.toBe(card.stamp);
  });

  it("hears it when there is nothing to do", async () => {
    await expect(plan(false)).rejects.toThrow("Nothing to do. Shop is open to the other projects.");
    own.walls = [wall({ state: "empty", joins: true, apps: 0, outside: [] })];
    await expect(plan(true)).rejects.toThrow("Nothing to do. There is nothing in Shop yet. What you put in it starts behind a wall.");
    await expect(tool.plan!({ project: "Nowhere", walled: true }, context)).rejects.toThrow('There is no project "Nowhere".');
    // Half a wall can be finished, and taken down as well.
    own.walls = [wall({ state: "partly" })];
    await expect(plan(true)).resolves.toBeTruthy();
    await expect(plan(false)).resolves.toBeTruthy();
  });

  it("says what is so afterwards, also what the wall doesn't hold", async () => {
    own.walls = [wall({ state: "walled", outside: [], doors: [{ app: "Database", id: "db", port: 5432, here: false }] })];
    expect(await run(true)).toMatchObject({ ok: true, summary: "Put a wall around Shop", text: "DONE. Shop is walled off. There is a way around the wall: port 5432 of this computer is open and leads straight to Database." });
    expect(moveProject).toHaveBeenCalledWith("shop", true, actor);
  });

  it("doesn't call it done when it isn't", async () => {
    own.end = { state: "failed", error: "The wall around Shop isn't finished. Other projects still reach Web." };
    expect(await run(true)).toMatchObject({ ok: false, text: "NOT DONE. The wall around Shop isn't finished. Other projects still reach Web." });
    // The wall itself is where it should be. Something else is wrong.
    own.walls = [wall({ state: "walled", outside: [] })];
    own.end = { state: "failed", error: "Shop is walled off, but the page of Web doesn't open anymore: it answers with an error (502)." };
    expect(await run(true)).toMatchObject({ ok: false, summary: own.end.error, text: `NOT WORKING: ${own.end.error}` });
    own.end = { state: "stopped" };
    own.walls = [wall({ state: "partly", outside: ["Web"] })];
    expect(await run(true)).toMatchObject({ ok: false, text: "NOT DONE. The owner stopped it. The wall around Shop is only half done. Other projects still reach Web." });
  });

  it("answers in time and tells the rest later", async () => {
    own.isSlow = true;
    const answer = run(true);
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect((await answer).text).toContain("STILL MOVING");
    expect(context.note).toHaveBeenCalledWith("Moving Web");
    context.note.mockClear();
    own.walls = [wall({ state: "walled", outside: [] })];
    own.finish();
    expect(await context.later.mock.calls[0][0]).toMatchObject({ ok: true, text: "DONE. Shop is walled off." });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(context.note).not.toHaveBeenCalled();
  });
});
