// Schedules run in UTC, with minute precision. The Dokploy command editor also
// accepts seconds and macros, which the workflow and backup schedulers do not.
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MAX_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function field(input: string, min: number, max: number, aliases: string[] = []) {
  const values = new Set<number>();
  function value(token: string) {
    if (/^\d+$/.test(token)) return Number(token);
    const index = aliases.indexOf(token.toLowerCase());
    return index < 0 ? NaN : min + index;
  }
  for (const part of input.split(",")) {
    const match = /^(\*|\d+|[a-z]{3})(?:-(\d+|[a-z]{3}))?(?:\/(\d+))?$/i.exec(part);
    if (!match) return null;
    const [, start = "", end, interval] = match;
    if (start === "*" && end) return null;
    const step = interval === undefined ? 1 : Number(interval);
    if (step < 1 || step > max - min + 1) return null;
    const from = start === "*" ? min : value(start);
    let to = end ? value(end) : start === "*" || interval ? max : from;
    // Sunday is both 0 and 7. Allow named ranges like fri-sun.
    if (aliases === WEEKDAYS && end?.toLowerCase() === "sun" && from > 0) to = 7;
    if (!(min <= from && from <= to && to <= max)) return null;
    for (let n = from; n <= to; n += step) values.add(aliases === WEEKDAYS ? n % 7 : n);
  }
  return [...values].sort((a, b) => a - b);
}

export function parseCron(expression: string) {
  if (typeof expression !== "string" || expression.length > 256 || /[^\t -~]/.test(expression)) return null;
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minute = "", hour = "", day = "", month = "", weekday = ""] = fields;
  const minutes = field(minute, 0, 59);
  const hours = field(hour, 0, 23);
  const days = field(day, 1, 31);
  const months = field(month, 1, 12, MONTHS);
  const weekdays = field(weekday, 0, 7, WEEKDAYS);
  if (!minutes || !hours || !days || !months || !weekdays) return null;
  // Traditional cron accepts either day when both are restricted. Wildcard
  // fields, including wildcard steps, narrow the match to their intersection.
  const eitherDay = !day.startsWith("*") && !weekday.startsWith("*");
  const firstDay = days[0] ?? 32;
  if (!eitherDay && !months.some((month) => firstDay <= (MAX_DAYS[month - 1] ?? 0))) return null;
  return { minutes, hours, days, months, weekdays, eitherDay };
}

export function validateCron(expression: string): boolean {
  return parseCron(expression) !== null;
}

/** First whole UTC minute strictly after the supplied instant. */
export function nextRun(expression: string, after: Date): Date {
  const schedule = parseCron(expression);
  if (!schedule || !(after instanceof Date) || !Number.isFinite(after.getTime())) {
    throw new RangeError("Invalid UTC schedule or start time.");
  }
  const { minutes, hours, days, months, weekdays, eitherDay } = schedule;
  const cursor = new Date(after);
  cursor.setUTCMinutes(cursor.getUTCMinutes() + 1, 0, 0);

  // The Gregorian calendar repeats every 400 years. Skip unselected months
  // and search permitted hours on matching days, including leap days.
  while (cursor.getUTCFullYear() <= after.getUTCFullYear() + 400) {
    if (!months.includes(cursor.getUTCMonth() + 1)) {
      cursor.setUTCMonth(cursor.getUTCMonth() + 1, 1);
      cursor.setUTCHours(0, 0);
      continue;
    }
    const day = days.includes(cursor.getUTCDate());
    const weekday = weekdays.includes(cursor.getUTCDay());
    if (eitherDay ? day || weekday : day && weekday) {
      for (const hour of hours) {
        if (hour < cursor.getUTCHours()) continue;
        const minute = minutes.find((m) => hour > cursor.getUTCHours() || m >= cursor.getUTCMinutes());
        if (minute !== undefined) {
          cursor.setUTCHours(hour, minute);
          if (Number.isFinite(cursor.getTime())) return cursor;
          break;
        }
      }
    }
    cursor.setUTCHours(24, 0);
  }
  throw new RangeError("No future time is representable for this schedule.");
}
