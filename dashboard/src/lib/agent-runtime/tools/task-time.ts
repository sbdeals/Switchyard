import { z } from "zod";
import { nextRun } from "../../platform/cron";
import { AgentError } from "../errors";

const days = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const plan = z.strictObject({
  title: z.string().max(60).trim().min(1).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u),
  task: z.string().max(2_000).trim().min(1),
  every: z.enum(["once", "hour", "day", "workday", "week", "month"]),
  at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  on: z.string().max(10).trim().toLowerCase().optional(),
});

export type TaskPlan = z.infer<typeof plan>;
type Rule = Pick<TaskPlan, "every" | "at" | "on">;

export function parseTask(input: unknown): TaskPlan {
  const parsed = plan.safeParse(input);
  if (!parsed.success) throw new AgentError(400, "Supply a title, task, frequency and time in HH:MM UTC.");
  const { every, on = "" } = parsed.data;
  if (every === "once") {
    const date = Date.parse(on + "T00:00:00Z");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(on) || !Number.isFinite(date) || new Date(date).toISOString().slice(0, 10) !== on) {
      throw new AgentError(400, "Choose a valid date in YYYY-MM-DD format.");
    }
  } else if (every === "month") {
    if (!/^(0?[1-9]|[12]\d|3[01])$/.test(on)) throw new AgentError(400, "Choose a day of the month from 1 to 31.");
  } else if (every === "week") {
    if (!days.includes(on)) throw new AgentError(400, "Choose a weekday by name, such as Monday.");
  } else if (on) {
    throw new AgentError(400, "Only one-time, weekly and monthly tasks take a date or day.");
  }
  return parsed.data;
}

/** Match the platform's UTC clock. Monthly dates beyond month end run on its last day. */
export function nextTaskTime({ every, at, on = "" }: Rule, after: number): number | null {
  if (every === "once") {
    const time = Date.parse(on + "T" + at + ":00Z");
    return time > after ? time : null;
  }
  const [hour, minute] = at.split(":").map(Number);
  if (every === "month") {
    const now = new Date(after);
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth();
    const occurrence = (m: number) => {
      const last = new Date(Date.UTC(year, m + 1, 0)).getUTCDate();
      return Date.UTC(year, m, Math.min(Number(on), last), hour, minute);
    };
    const current = occurrence(month);
    return current > after ? current : occurrence(month + 1);
  }
  const dow = every === "workday" ? "1-5" : every === "week" ? days.indexOf(on) : "*";
  return nextRun([minute, every === "hour" ? "*" : hour, "*", "*", dow].join(" "), new Date(after)).getTime();
}

export function taskFrequency({ every, at, on }: Rule) {
  if (every === "hour") return "every hour at " + at.slice(2) + " UTC";
  const when = {
    once: "once on " + on,
    week: "every " + on,
    month: "monthly on day " + on + (Number(on) > 28 ? " or the last day" : ""),
    workday: "Monday to Friday",
    day: "daily",
  }[every];
  return when + " at " + at + " UTC";
}
