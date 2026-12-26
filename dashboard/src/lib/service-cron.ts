// Shared by the settings preview, configuration importer and CLI.
import { nextRun, parseCron, validateCron } from "./platform/cron.ts";

export const SERVICE_CRON_NAME = "Switchyard service cron";
export const INVALID_SERVICE_CRON = "Use five valid UTC cron fields, for example 0 3 * * 1-5.";
export { validateCron as validateServiceCron };

export function serviceCronError(expression: string | null, command: string | null): string | null {
  if (expression === null) return null;
  if (!validateCron(expression)) return INVALID_SERVICE_CRON;
  if (typeof command !== "string" || !command.trim() || command.includes("\0")) {
    return "Set a start command in Build or include deploy.startCommand in your config first.";
  }
  return null;
}

type Schedule = { name?: string; enabled?: boolean; timezone?: string | null; cronExpression?: string };

export class ServiceCronConflict extends Error {}

/** Never mistake a different command schedule for the service's UTC cron. */
export function getServiceCronSchedule(schedules: readonly Schedule[]): string | null {
  const matches = schedules.filter(row => row.name === SERVICE_CRON_NAME);
  if (matches.length > 1) {
    throw new ServiceCronConflict("Multiple service crons found. Keep only one in Schedules.");
  }
  const [row] = matches;
  if (!row || row.enabled === false) return null;
  if ((row.timezone && !["UTC", "Etc/UTC"].includes(row.timezone)) ||
      !row.cronExpression || !validateCron(row.cronExpression)) {
    throw new ServiceCronConflict("Review the service cron in Schedules. It must use five fields and UTC.");
  }
  return row.cronExpression;
}

const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number) => String(n).padStart(2, "0");

function timing(minutes: number[], hours: number[]): string {
  const [minute = 0, step = 0] = minutes;
  if (hours.length === 24) {
    if (minutes.length === 60) return "Every minute";
    if (minutes.length === 1) return minute === 0 ? "Every hour" : `Hourly at minute ${pad(minute)}`;
    if (minute === 0 && step * minutes.length === 60 && minutes.every((m, i) => m === i * step)) {
      return `Every ${step} minutes`;
    }
    return `Hourly at minutes ${minutes.map(pad).join(", ")}`;
  }
  if (minutes.length * hours.length <= 6) {
    return "At " + hours.flatMap(h => minutes.map(m => `${pad(h)}:${pad(m)}`)).join(", ");
  }
  const when = minutes.length === 60 ? "Every minute" : "At minutes " + minutes.map(pad).join(", ");
  return `${when} during hours ${hours.map(pad).join(", ")}`;
}

export function describeServiceCron(expression: string): string {
  const parsed = parseCron(expression);
  if (!parsed) throw new RangeError(INVALID_SERVICE_CRON);
  const { minutes, hours, days, eitherDay } = parsed;
  const daily = eitherDay && (days.length === 31 || parsed.weekdays.length === 7);
  const dates = days.length === 31 ? "" : `day${days.length === 1 ? "" : "s"} ${days.join(", ")}`;
  const week = parsed.weekdays.length === 7 ? "" : parsed.weekdays.join() === "1,2,3,4,5"
    ? "weekdays" : parsed.weekdays.map(d => weekdays[d]).join(", ");
  const when = daily ? "" : [dates, week].filter(Boolean).join(eitherDay ? " or " : " and ");
  const month = parsed.months.length === 12 ? "" : " in " + parsed.months.map(m => months[m - 1]).join(", ");
  const times = timing(minutes, hours);
  const day = when ? ` on ${when}` : hours.length === 24 ? "" : " daily";
  return `${times}${day}${month} (UTC)`;
}

/** Evaluate UTC first so skipped and repeated local hours never move a run. */
export function nextServiceCronRuns(expression: string, after: Date, timeZone?: string) {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone, month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit",
    hourCycle: "h23", timeZoneName: "short",
  });
  let cursor = after;
  return Array.from({ length: 3 }, () => {
    cursor = nextRun(expression, cursor);
    return { utc: cursor.toISOString(), local: format.format(cursor) };
  });
}
