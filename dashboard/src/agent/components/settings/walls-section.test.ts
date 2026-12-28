import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Job } from "@/agent/lib/core/types";
import type { ProjectWall } from "@/agent/lib/walls/types";
import { moving } from "@/agent/lib/walls/words";
import { ProjectLine } from "./WallsSection";

const wall = (extra: Partial<ProjectWall> = {}): ProjectWall => ({ id: "shop", name: "Shop", state: "open", apps: 2, joins: false, outside: ["Web", "Database"], gaps: [], doors: [], ...extra });
const job = (extra: Partial<Job> = {}): Job => ({ id: "j", kind: "walls", subject: "shop", title: moving("Shop", true), state: "running", progress: 0.4, note: "Moving Web", startedAt: 1, finishedAt: null, ...extra });
const text = (of: ProjectWall, last?: Job, at = 9) => renderToStaticMarkup(createElement(ProjectLine, { wall: of, job: last, at })).replace(/<[^>]+>/g, "|").replace(/\|+/g, "|").replaceAll("&#x27;", "'");

describe("one project in the list of walls", () => {
  it("says how it stands, and offers what can be done about it", () => {
    expect(text(wall())).toContain("|Shop|2 apps, open to the others|Put a wall around it|");
    expect(text(wall({ state: "walled", apps: 1, outside: [], joins: true }))).toContain("|1 app, walled off|Take the wall down|");
    expect(text(wall({ state: "partly", outside: ["Web"], joins: true }))).toContain("half done|Other projects still reach Web.|Finish the wall|Take it down|");
    expect(text(wall({ state: "empty", apps: 0, joins: true }))).toContain("|nothing in it yet|What you put in it starts behind a wall.|Take the wall down|");
    expect(text(wall({ state: "empty", apps: 0 }))).toContain("What you put in it is open to the others.|Put a wall around it|");
  });

  it("never shows a closed lock on a wall with a gap", () => {
    const lock = (of: ProjectWall) => /lucide-(lock-open|lock)\b/.exec(renderToStaticMarkup(createElement(ProjectLine, { wall: of, at: 9 })))?.[1];
    expect(lock(wall({ state: "walled", outside: [] }))).toBe("lock");
    const gap = wall({ state: "walled", outside: [], gaps: [{ app: "Portainer", free: "docker" }] });
    expect(lock(gap)).toBe("lock-open");
    expect(text(gap)).toContain("walled off, with a gap|Portainer may steer everything on this computer, so no wall holds it.");
    for (const state of ["open", "partly", "empty"] as const) expect(lock(wall({ state }))).toBe("lock-open");
  });

  it("offers nothing while it moves", () => {
    const running = text(wall({ state: "partly" }), job());
    expect(running).toContain("Moving Web");
    expect(running).not.toContain("Finish the wall");
  });

  it("doesn't fall back to how it was while the list is older than the end of the move", () => {
    const done = job({ state: "done", note: "Shop is walled off", finishedAt: 5 });
    expect(text(wall(), done, 4)).toContain("Putting a wall around Shop");
    expect(text(wall(), done, 4)).not.toContain("Put a wall around it");
    expect(text(wall({ state: "walled", outside: [] }), done, 6)).toContain("Take the wall down");
  });

  it("goes on saying what went wrong until it is over", () => {
    const failed = job({ state: "failed", error: "The wall around Shop isn't finished. Web didn't start again." });
    expect(text(wall({ state: "partly" }), failed)).toContain("Web didn't start again.");
    // Nothing had changed yet.
    expect(text(wall(), failed)).toContain("Web didn't start again.");
    // The last app got behind the wall in another way.
    expect(text(wall({ state: "walled", outside: [] }), failed)).not.toContain("isn't finished");
    expect(text(wall({ state: "walled", outside: [] }), job({ state: "failed", title: moving("Shop", false), error: "It is only half down." }))).toContain("It is only half down.");
  });

  it("tells who listens instead of looking when it is done", () => {
    expect(renderToStaticMarkup(createElement(ProjectLine, { wall: wall({ state: "walled", outside: [] }), job: job({ state: "done", note: "Shop is walled off" }), at: 9 }))).toMatch(/role="status"[^>]*>Shop is walled off</);
  });
});
