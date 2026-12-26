import { describe, expect, it } from "vitest";
import {
  describeServiceCron, getServiceCronSchedule, nextServiceCronRuns, SERVICE_CRON_NAME,
  ServiceCronConflict, serviceCronError, validateServiceCron,
} from "./service-cron";

describe("service cron", () => {
  it.each([
    ["* * * * *", "Every minute"],
    ["*/15 * * * *", "Every 15 minutes"],
    ["0 * * * *", "Every hour"],
    ["0 5 * * *", "At 05:00 daily"],
    ["30 9 * * mon-fri", "At 09:30 on weekdays"],
    ["30 9 1 * mon", "At 09:30 on day 1 or Mon"],
    ["15,45 2,15 * JAN 7", "At 02:15, 02:45, 15:15, 15:45 on Sun in Jan"],
  ])("describes %s", (expression, label) => {
    expect(validateServiceCron(expression)).toBe(true);
    expect(describeServiceCron(expression)).toBe(`${label} (UTC)`);
  });

  it.each(["@daily", "60 * * * *", "0 2 30 feb *", "0 2 * * * *", "*/0 * * * *", "* * * * *\n"])(
    "rejects %j in validation and preview", expression => {
      expect(validateServiceCron(expression)).toBe(false);
      expect(() => describeServiceCron(expression)).toThrow(RangeError);
      expect(() => nextServiceCronRuns(expression, new Date())).toThrow(RangeError);
    },
  );

  it("keeps UTC cadence through a repeated local hour", () => {
    const after = new Date("2026-11-01T04:30:00Z");
    const runs = nextServiceCronRuns("30 * * * *", after, "America/New_York");
    expect(runs.map(run => run.utc)).toEqual([
      "2026-11-01T05:30:00.000Z",
      "2026-11-01T06:30:00.000Z",
      "2026-11-01T07:30:00.000Z",
    ]);
    expect(runs[0].local).toContain("01:30");
    expect(runs[1].local).toContain("01:30");
    expect(runs[0].local).not.toEqual(runs[1].local);
    expect(after.toISOString()).toBe("2026-11-01T04:30:00.000Z");
  });

  it("requires an explicit nonblank start command when enabling a schedule", () => {
    expect(serviceCronError("0 0 * * *", "  ")).toMatch(/start command/);
    expect(serviceCronError("0 0 * * *", "npm run sync")).toBeNull();
    expect(serviceCronError(null, null)).toBeNull();
  });

  it("exports an active native UTC schedule unambiguously", () => {
    const schedule = { name: SERVICE_CRON_NAME, cronExpression: "0 0 * * *", timezone: "UTC" };
    expect(getServiceCronSchedule([{ name: "other" }, schedule])).toBe(schedule.cronExpression);
    expect(getServiceCronSchedule([{ ...schedule, enabled: false }])).toBeNull();
    expect(() => getServiceCronSchedule([schedule, schedule])).toThrow(ServiceCronConflict);
    expect(() => getServiceCronSchedule([{ ...schedule, timezone: "PST" }])).toThrow(ServiceCronConflict);
    expect(() => getServiceCronSchedule([{ ...schedule, cronExpression: "bad" }])).toThrow(ServiceCronConflict);
  });
});
