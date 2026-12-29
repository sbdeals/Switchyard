import { describe, expect, it } from "vitest";
import { nextTime, ruleProblem, ruleWords, said, startOfDay, type Rule } from "./when";

const BERLIN = "Europe/Berlin";
const at = (text: string) => Date.parse(text);
const next = (rule: Rule, after: string, zone = BERLIN) => { const time = nextTime(rule, zone, at(after)); return time === null ? null : new Date(time).toISOString(); };

describe("the next time", () => {
  it("is today if it is still to come, otherwise tomorrow", () => {
    const rule: Rule = { every: "day", at: "08:00" };
    expect(next(rule, "2026-12-26T06:59:59Z")).toBe("2026-12-26T07:00:00.000Z");
    expect(next(rule, "2026-12-26T07:00:00Z")).toBe("2026-12-27T07:00:00.000Z");
  });

  it("follows the clock on the wall when it changes", () => {
    const rule: Rule = { every: "day", at: "08:00" };
    expect(next(rule, "2027-03-27T12:00:00Z")).toBe("2027-03-28T06:00:00.000Z");
    expect(next(rule, "2027-10-30T12:00:00Z")).toBe("2027-10-31T07:00:00.000Z");
    // 02:30 doesn't exist on that night.
    expect(next({ every: "day", at: "02:30" }, "2027-03-28T00:00:00Z")).toBe("2027-03-28T01:30:00.000Z");
  });

  it("finds the right day of the week and of the month", () => {
    expect(next({ every: "week", at: "09:00", on: "monday" }, "2026-12-26T10:00:00Z")).toBe("2026-12-28T08:00:00.000Z");
    expect(next({ every: "week", at: "09:00", on: "saturday" }, "2026-12-26T10:00:00Z")).toBe("2027-01-02T08:00:00.000Z");
    expect(next({ every: "workday", at: "09:00" }, "2026-12-25T10:00:00Z")).toBe("2026-12-28T08:00:00.000Z");
    expect(next({ every: "month", at: "09:00", on: "1" }, "2026-12-26T10:00:00Z")).toBe("2027-01-01T08:00:00.000Z");
    expect(next({ every: "month", at: "09:00", on: "31" }, "2027-01-31T10:00:00Z")).toBe("2027-02-28T08:00:00.000Z");
  });

  it("knows places where the hour doesn't begin at the full hour", () => {
    expect(next({ every: "hour", at: "00:15" }, "2026-12-26T10:00:00Z", "Asia/Kolkata")).toBe("2026-12-26T10:45:00.000Z");
    expect(next({ every: "hour", at: "00:15" }, "2026-12-26T10:15:00Z")).toBe("2026-12-26T11:15:00.000Z");
    expect(next({ every: "day", at: "08:00" }, "2026-12-26T10:00:00Z", "Pacific/Auckland")).toBe("2026-12-26T19:00:00.000Z");
  });

  it("comes once for something that happens once", () => {
    const rule: Rule = { every: "once", at: "18:00", on: "2026-12-31" };
    expect(next(rule, "2026-12-26T10:00:00Z")).toBe("2026-12-31T17:00:00.000Z");
    expect(next(rule, "2026-12-31T17:00:00Z")).toBeNull();
  });
});

describe("a rule", () => {
  it("is refused with a reason when it makes no sense", () => {
    expect(ruleProblem({ every: "day", at: "8" })).toMatch(/08:00/);
    expect(ruleProblem({ every: "week", at: "08:00", on: "funday" })).toMatch(/monday/);
    expect(ruleProblem({ every: "month", at: "08:00", on: "32" })).toMatch(/1 to 31/);
    expect(ruleProblem({ every: "once", at: "08:00", on: "2027-02-29" })).toMatch(/date/);
    expect(ruleProblem({ every: "fortnight" as "week", at: "08:00" })).toMatch(/one of/);
    expect(ruleProblem({ every: "month", at: "08:00", on: "31" })).toBeNull();
  });

  it("can be said", () => {
    expect(ruleWords({ every: "day", at: "08:00" })).toBe("Every day at 8:00 AM");
    expect(ruleWords({ every: "hour", at: "00:15" })).toBe("Every hour at :15");
    expect(ruleWords({ every: "week", at: "09:00", on: "monday" })).toBe("Every Monday at 9:00 AM");
    expect(ruleWords({ every: "month", at: "09:00", on: "22" })).toBe("Every month on the 22nd at 9:00 AM");
    expect(ruleWords({ every: "once", at: "18:00", on: "2026-12-31" })).toBe("Once, on December 31, 2026 at 6:00 PM");
    expect(["00:00", "00:05", "11:59", "12:00", "23:59"].map(said)).toEqual(["12:00 AM", "12:05 AM", "11:59 AM", "12:00 PM", "11:59 PM"]);
    expect(ruleWords({ every: "day", at: "18:00" }, () => "six")).toBe("Every day at six");
  });
});

it("knows when a day began, also on the day the clocks change", () => {
  expect(new Date(startOfDay("America/New_York", Date.UTC(2026, 11, 26, 16))).toISOString()).toBe("2026-12-26T05:00:00.000Z");
  expect(new Date(startOfDay("America/New_York", Date.UTC(2026, 11, 27, 3))).toISOString()).toBe("2026-12-26T05:00:00.000Z");
  // The clocks went forward at two in the morning.
  expect(new Date(startOfDay("America/New_York", Date.UTC(2026, 2, 8, 18))).toISOString()).toBe("2026-03-08T05:00:00.000Z");
  expect(new Date(startOfDay("Asia/Kolkata", Date.UTC(2026, 11, 26, 20))).toISOString()).toBe("2026-12-26T18:30:00.000Z");
});
