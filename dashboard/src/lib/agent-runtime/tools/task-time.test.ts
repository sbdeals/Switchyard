import { describe, expect, it } from "vitest";
import { nextTaskTime, parseTask } from "./task-time";

const plan = { title: "Review services", task: "Check deployment health.", at: "09:15", every: "day" };
const after = Date.parse("2028-01-28T09:15:00Z"); // Friday

describe("Agent task times in UTC", () => {
  it.each([
    ["once", "2028-02-29", "2028-02-29T09:15:00Z"],
    ["hour", undefined, "2028-01-28T10:15:00Z"],
    ["day", undefined, "2028-01-29T09:15:00Z"],
    ["workday", undefined, "2028-01-31T09:15:00Z"],
    ["week", "FRIDAY", "2028-02-04T09:15:00Z"],
    ["month", "31", "2028-01-31T09:15:00Z"],
  ])("chooses the next strictly later %s occurrence", (every, on, next) => {
    const rule = parseTask({ ...plan, every, on });
    expect(nextTaskTime(rule, after)).toBe(Date.parse(next));
    if (every === "once") expect(nextTaskTime(rule, Date.parse(next))).toBeNull();
  });

  it("clamps to the last day then returns to the requested day next month", () => {
    const rule = parseTask({ ...plan, every: "month", on: "31" });
    const date = (day: string) => Date.parse(day + "T09:15:00Z");
    expect(nextTaskTime(rule, date("2028-01-31"))).toBe(date("2028-02-29"));
    expect(nextTaskTime(rule, date("2028-02-29"))).toBe(date("2028-03-31"));
    expect(nextTaskTime(rule, date("2028-12-31"))).toBe(date("2029-01-31"));
    expect(nextTaskTime(rule, date("2029-01-31"))).toBe(date("2029-02-28"));
  });

  it.each([
    { title: " " }, { task: "" }, { at: "24:00" }, { at: "01:60" }, { every: "minute" },
    { every: "week" }, { every: "week", on: "2" }, { every: "month", on: "0" },
    { every: "month", on: "32" }, { every: "once", on: "2029-02-29" }, { every: "once", on: "12:45" },
    { every: "day", on: "monday" }, { actorId: "other" },
  ])("rejects invalid input %j", override => {
    expect(() => parseTask({ ...plan, ...override })).toThrow();
  });
});
