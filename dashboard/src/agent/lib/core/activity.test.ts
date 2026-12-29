import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { finishActivity, listActivity, recordActivity } from "./activity";
import { all, closeDb, one, run } from "./db";
import { subscribe } from "./live";
import type { Actor, LiveEvent } from "./types";

vi.mock("server-only", () => ({}));

beforeEach(() => vi.stubEnv("SWITCHYARD_DB", ":memory:"));
afterEach(() => { closeDb(); vi.unstubAllEnvs(); vi.useRealTimers(); });

const friday: Actor = { kind: "assistant", name: "Friday" };
const sam: Actor = { kind: "owner", name: "sam@example.test" };
const shop = { kind: "application", id: "a1", name: "shop" } as const;
const titles = (filter?: Parameters<typeof listActivity>[0]) => listActivity(filter).map(({ title }) => title);

function heard(): LiveEvent[] {
  const events: LiveEvent[] = [];
  subscribe((event) => events.push(event));
  return events;
}

describe("the list of what was done", () => {
  it("finds one person, whatever they were called, one app, and only what failed", () => {
    recordActivity({ actor: sam, action: "application.stop", title: "by mail", target: shop, result: "done" });
    recordActivity({ actor: { kind: "owner", name: "Sam" }, action: "agent.change", title: "by name", result: "done" });
    recordActivity({ actor: { kind: "owner", name: "Alex" }, action: "application.stop", title: "somebody else", target: shop, result: "failed" });
    recordActivity({ actor: friday, action: "assistant.app_power", title: "the assistant", target: shop, result: "failed" });
    recordActivity({ actor: friday, action: "look.read_logs", title: "a look", target: shop, result: "failed" });

    expect(titles({ actor: "owner", names: ["sam@example.test", "Sam"] })).toEqual(["by name", "by mail"]);
    expect(titles({ actor: "assistant" })).toEqual(["the assistant"]);
    expect(titles({ failed: true })).toEqual(["the assistant", "somebody else"]);
    expect(titles({ failed: true, looks: true, targetId: "a1", actor: "assistant" })).toEqual(["a look", "the assistant"]);
    expect(titles({ actor: "owner", names: [] })).toEqual([]);
  });

  it("goes back page by page without missing or repeating one, also when new ones arrive", () => {
    for (let i = 0; i < 7; i++) recordActivity({ actor: sam, action: "x", title: `${i}`, result: "done" });
    const first = listActivity({ limit: 3 });
    recordActivity({ actor: sam, action: "x", title: "new", result: "done" });
    const second = listActivity({ limit: 3, before: first.at(-1)!.id });
    const third = listActivity({ limit: 3, before: second.at(-1)!.id });
    expect([...first, ...second, ...third].map(({ title }) => title)).toEqual(["6", "5", "4", "3", "2", "1", "0"]);
  });

  it("keeps the newest 50,000 changes, and looks don't push them out", () => {
    const at = Date.now() - 1_000_000;
    run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50100)
      INSERT INTO activity (id, at, actor_kind, actor_name, action, title, result)
      SELECT printf('act_0%08d_x', i), ${at} + i, 'owner', 'Sam', 'x', 'old ' || i, 'done' FROM n`);
    for (let i = 0; i < 200; i++) recordActivity({ actor: friday, action: "look.read_logs", title: "a look", result: "done" });
    expect(one("SELECT COUNT(*) AS n, MIN(title) AS oldest FROM activity WHERE action = 'x'")).toMatchObject({ n: 50_000 });
    expect(one("SELECT title FROM activity ORDER BY id LIMIT 1")).toMatchObject({ title: "old 101" });
    expect(one("SELECT COUNT(*) AS n FROM activity WHERE action LIKE 'look.%'")).toMatchObject({ n: 200 });
  });

  it("asks the database for each filter without reading everything", () => {
    const plan = (sql: string, ...values: string[]) => all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...values).map(({ detail }) => detail).join("; ");
    const newest = "AND action NOT LIKE 'look.%' ORDER BY id DESC LIMIT 51";
    expect(plan(`SELECT * FROM activity WHERE target_id = ? ${newest}`, "a1")).toContain("activity_app (target_id=?)");
    expect(plan(`SELECT * FROM activity WHERE actor_kind = ? AND actor_name IN (?) ${newest}`, "agent", "Codex")).toContain("activity_who");
    expect(plan(`SELECT * FROM activity WHERE result = 'failed' ${newest}`)).toContain("activity_failed");
  });
});

describe("something that takes longer", () => {
  it("is in the list from the start, and says how it ended in the same line", () => {
    const events = heard();
    const begun = recordActivity({ actor: sam, action: "application.deploy", title: "Put shop online", target: shop, result: "waiting" });
    const ended = finishActivity(begun.id, { result: "failed", error: "Not found.", ms: 4_000 });
    expect(ended).toMatchObject({ id: begun.id, at: begun.at, title: "Put shop online", result: "failed", error: "Not found.", ms: 4_000 });
    expect(listActivity()).toEqual([ended]);
    expect(events).toEqual([{ type: "activity", entry: begun }, { type: "activity", entry: ended }]);
  });

  it("changes nothing when the line is gone", () => {
    const events = heard();
    expect(finishActivity("act_gone", { result: "done" })).toBeNull();
    expect(events).toEqual([]);
  });
});

describe("something found afterwards", () => {
  it("gets its place in time, and is there once however often it is found", () => {
    const start = Date.now() + 60_000;
    vi.useFakeTimers({ now: start });
    recordActivity({ actor: sam, action: "x", title: "before", result: "done" });
    vi.setSystemTime(start + 60_000);
    recordActivity({ actor: sam, action: "x", title: "after", result: "done" });
    const found = { at: start + 30_000, key: "deployment-1" };
    const entry = recordActivity({ actor: sam, action: "x", title: "between", result: "done", found });
    recordActivity({ actor: sam, action: "x", title: "between", result: "done", found });
    recordActivity({ actor: sam, action: "x", title: "same moment", result: "done", found: { ...found, key: "deployment-2" } });
    expect(entry.at).toBe(found.at);
    expect(titles()[0]).toBe("after");
    expect(titles().slice(1, 3).sort()).toEqual(["between", "same moment"]);
    expect(titles()[3]).toBe("before");
  });

  it("tells the open pages only about what is news", () => {
    const events = heard();
    recordActivity({ actor: sam, action: "x", title: "last week", result: "done", found: { at: Date.now() - 7 * 86_400_000, key: "a" } });
    recordActivity({ actor: sam, action: "x", title: "just now", result: "done", found: { at: Date.now() - 20_000, key: "b" } });
    expect(events.map((event) => event.type === "activity" && event.entry.title)).toEqual(["just now"]);
  });
});
