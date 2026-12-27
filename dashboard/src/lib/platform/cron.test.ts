import { describe, expect, it } from "vitest";
import { nextRun, validateCron } from "./cron";

describe("UTC platform schedules", () => {
  it.each([
    "* * * * *", "  00\t12 1 * * ", "5,10-15/2 4/5 * JAN,mar-jul Mon-Fri",
    "0 0 29 FEB *", "59 23 31 2,12 0", "30 9 * * 7", "1 2 * * FRI-sun",
  ])("accepts %s", (expression) => {
    expect(validateCron(expression)).toBe(true);
  });

  it.each([
    "", "@daily", "0 12 * *", "0 0 12 * * *", "* * * * *\n", "0 0 * * 0;id",
    "0 0 * * $(id)", "0 0 * * sun0", "0 0 * jan1 *", "0 0 * * ?",
    "60 * * * *", "* 24 * * *", "* * 32 * *", "* * * 13 *", "* * * * 8",
    "0 0 0 * *", "0 0 * 0 *", "0 0 30 feb *", "0 0 31 apr,jun *",
    "*/0 * * * *", "*/61 * * * *", "1, * * * *", "1,,2 * * * *", "*-2 * * * *",
    "0 0 * * fri-mon", "0 0 * * -1", "0 0 * * 5-8", "2-1 * * * *",
    "0 0 * * mon/NaN", "0 0 * * */1.5", "1/2/3 * * * *", "0".repeat(256) + " * * * *",
  ])("rejects %s before scheduling", (expression) => {
    expect(validateCron(expression)).toBe(false);
    expect(() => nextRun(expression, new Date())).toThrow(RangeError);
  });

  it.each([
    ["* * * * *", "2026-04-12T07:30:00Z", "2026-04-12T07:31:00Z"],
    ["*/15 * * * *", "2026-04-12T07:14:59.999Z", "2026-04-12T07:15:00Z"],
    ["15,0,30 8-16/2 * * *", "2026-04-12T08:30:01Z", "2026-04-12T10:00:00Z"],
    ["3/10 3 * * *", "2026-04-12T03:04:00Z", "2026-04-12T03:13:00Z"],
    ["0 0 * * *", "2026-12-31T23:59:59Z", "2027-01-01T00:00:00Z"],
    ["0 0 * * 7", "2026-04-12T00:00:00Z", "2026-04-19T00:00:00Z"],
    ["0 0 * * fri-sun", "2026-04-11T01:00:00Z", "2026-04-12T00:00:00Z"],
    ["5 1 * * Mon-Fri", "2026-04-10T02:00:00Z", "2026-04-13T01:05:00Z"],
    ["0 9 1 * mon", "2026-03-31T12:00:00Z", "2026-04-01T09:00:00Z"],
    ["0 9 1 * mon", "2026-04-01T12:00:00Z", "2026-04-06T09:00:00Z"],
    ["0 0 31 feb mon", "2026-02-01T00:00:00Z", "2026-02-02T00:00:00Z"],
    ["0 9 */2 * mon", "2026-04-01T12:00:00Z", "2026-04-13T09:00:00Z"],
    ["5 8 31 * *", "2026-03-31T12:00:00Z", "2026-05-31T08:05:00Z"],
    ["0 0 29 feb *", "2096-02-29T00:00:00Z", "2104-02-29T00:00:00Z"],
    ["0 0 1 jan *", "2026-12-31T22:00:00-05:00", "2028-01-01T00:00:00Z"],
  ])("finds the next %s after %s without changing the input", (expression, from, expected) => {
    const after = new Date(from);
    expect(nextRun(expression, after)).toEqual(new Date(expected));
    expect(after).toEqual(new Date(from));
  });

  it("fails safely on runtime type errors, date overflow and invalid dates", () => {
    expect(validateCron(null as unknown as string)).toBe(false);
    expect(() => nextRun("* * * * *", new Date(NaN))).toThrow(RangeError);
    expect(() => nextRun("* * * * *", new Date(8.64e15))).toThrow(RangeError);
    expect(() => nextRun("secret-field", new Date())).toThrow(/^Invalid UTC schedule or start time\.$/);
  });
});
