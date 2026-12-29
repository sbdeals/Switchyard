import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ActivityEntry } from "../core/types";
import { around, arrive, byDay, catchUp, dayName, extend, needsYou, newAbove, type List } from "./list";

const zone = process.env.TZ;
beforeAll(() => { process.env.TZ = "Europe/Rome"; });
afterAll(() => { process.env.TZ = zone; });

const entry = (id: string, more: Partial<ActivityEntry> = {}): ActivityEntry => ({
  id, at: 0, actor: { kind: "owner", name: "Sam" }, action: "x", title: id, detail: "", target: null, result: "done", error: null, ms: null, approvalId: null, ...more,
});
const list = (ids: string, older = false): List => ({ entries: [...ids].map((id) => entry(id)), older, me: [], fresh: new Set() });
const ids = ({ entries }: { entries: ActivityEntry[] }) => entries.map(({ id }) => id).join("");

describe("the list on the page", () => {
  it("puts what happens now on top, and says that it is new", () => {
    const next = arrive(list("cba"), entry("d"));
    expect(ids(next)).toBe("dcba");
    expect([...next.fresh]).toEqual(["d"]);
  });

  it("changes an entry where it is when it ends, without calling it new", () => {
    const next = arrive(list("cba"), entry("b", { result: "failed", error: "No room left." }));
    expect(ids(next)).toBe("cba");
    expect(next.entries[1]).toMatchObject({ result: "failed", error: "No room left." });
    expect(next.fresh.size).toBe(0);
  });

  it("puts something found later at its own time, but nothing below where the list ends so far", () => {
    expect(ids(arrive(list("db"), entry("c")))).toBe("dcb");
    expect(ids(arrive(list("dc", true), entry("a")))).toBe("dc");
    expect(ids(arrive(list("dc"), entry("a")))).toBe("dca");
    expect(ids(arrive(list(""), entry("a")))).toBe("a");
  });

  it("counts what came in above the place where somebody reads, but not what another view shows besides", () => {
    const read = arrive(arrive(list("cba"), entry("d")), entry("f"));
    expect(newAbove(read, "d")).toBe(1);
    expect(newAbove(read, "")).toBe(2);
    expect(newAbove(read, null)).toBe(0);
    expect(newAbove(list("gfedcba"), "d")).toBe(0);
  });

  it("goes on further back, and knows when that was all", () => {
    const next = extend(list("dc", true), { entries: [entry("b"), entry("a")], older: false, me: [] });
    expect(ids(next)).toBe("dcba");
    expect(next.older).toBe(false);
  });

  it("catches up after a break without losing what was loaded", () => {
    const page = { entries: [entry("f"), entry("e"), entry("d", { result: "failed" })], older: true, me: [] };
    const next = catchUp(list("dcba"), page);
    expect(ids(next)).toBe("fedcba");
    expect(next).toMatchObject({ older: false, entries: [{}, {}, { result: "failed" }, {}, {}, {}] });
    expect([...next.fresh]).toEqual(["f", "e"]);
  });

  it("doesn't grow at its end when it catches up: that is for the next page", () => {
    const page = { entries: [..."edcba"].map((id) => entry(id)), older: true, me: [] };
    const next = catchUp(list("dc", true), page);
    expect(ids(next)).toBe("edc");
    expect(next.older).toBe(true);
  });

  it("starts over after a break so long that something would be missing in between", () => {
    const page = { entries: [entry("y"), entry("x")], older: true, me: ["Sam"] };
    expect(ids(catchUp(list("dcba"), page))).toBe("yx");
    expect(ids(catchUp(list(""), page))).toBe("yx");
    // Nothing is missing if that page is all there is.
    expect(ids(catchUp(list("a"), { ...page, older: false }))).toBe("yxa");
    expect(catchUp(list("a"), { ...page, older: false }).me).toEqual(["Sam"]);
  });
});

describe("days", () => {
  const at = (text: string) => Date.parse(text);

  it("are those of the person who looks", () => {
    const days = byDay([entry("c", { at: at("2026-12-26T00:10:00+01:00") }), entry("b", { at: at("2026-12-25T23:50:00+01:00") }), entry("a", { at: at("2026-12-25T00:00:00+01:00") })]);
    expect(days.map(({ entries }) => entries.map(({ id }) => id).join(""))).toEqual(["c", "ba"]);
  });

  it.each([
    ["2026-12-26T00:01:00+01:00", "Today", "December 26"],
    ["2026-12-25T23:59:00+01:00", "Yesterday", "December 25"],
    ["2026-12-20T12:00:00+01:00", "Sunday", "December 20"],
    ["2026-12-19T12:00:00+01:00", "December 19", "Saturday"],
    ["2025-12-26T12:00:00+01:00", "December 26, 2025", "Friday"],
    // The clocks of two computers are never quite the same.
    ["2026-12-27T00:01:00+01:00", "Today", "December 27"],
  ])("%s is called %s", (day, name, date) => {
    expect(dayName(at(day), at("2026-12-26T23:59:00+01:00"))).toEqual({ name, date });
  });

  it("stay whole days when the clocks change", () => {
    expect(dayName(at("2026-10-25T00:30:00+02:00"), at("2026-10-26T00:10:00+01:00")).name).toBe("Yesterday");
    expect(dayName(at("2026-03-29T23:30:00+02:00"), at("2026-03-30T00:30:00+02:00")).name).toBe("Yesterday");
  });
});

describe("the words", () => {
  it.each([
    [0, 0, "Nothing needs you right now."],
    [1, 0, "One thing waits for your OK."],
    [3, 0, "3 things wait for your OK."],
    [0, 1, "One thing is wrong."],
    [0, 2, "2 things are wrong."],
    [1, 1, "One thing waits for your OK, and one is wrong."],
    [2, 3, "2 things wait for your OK, and 3 are wrong."],
  ])("%i waiting and %i wrong: %s", (waiting, wrong, words) => expect(needsYou(waiting, wrong)).toBe(words));

  it.each([
    ["Put shop online", "shop", ["Put ", "shop", " online"]],
    ["Restarted test-shop", "shop", null],
    ["Put shopping online", "shop", null],
    ["Put a online", "a", ["Put ", "a", " online"]],
    ["Moved test-shop next to “shop”", "shop", ["Moved test-shop next to “", "shop", "”"]],
    ["Changed 3 settings", "shop", null],
    ["Put c++ (new) online", "c++ (new)", ["Put ", "c++ (new)", " online"]],
    ["Put it online", "", null],
  ])("finds the app in %s", (title, name, parts) => expect(around(title, name)).toEqual(parts));
});
