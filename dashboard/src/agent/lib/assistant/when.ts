/** "Every Monday at 09:00": what that means on somebody's clock, and how to say it. */

export const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
export const EVERY = ["once", "hour", "day", "workday", "week", "month"] as const;

export interface Rule {
  every: (typeof EVERY)[number];
  /** "08:00" on the owner's clock. Every hour: only the minutes count. */
  at: string;
  /** week: "monday" · month: "1" to "31" · once: "2026-12-31" */
  on?: string;
}

interface Local { year: number; month: number; day: number; hour: number; minute: number }

function localOf(instant: number, zone: string): Local {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric",
  }).formatToParts(instant);
  const of = (type: string) => Number(parts.find((part) => part.type === type)!.value);
  return { year: of("year"), month: of("month"), day: of("day"), hour: of("hour"), minute: of("minute") };
}

/** The moment at which a clock there shows this. In the hour that is left out in spring: an hour later. */
function instantOf({ year, month, day, hour, minute }: Local, zone: string): number {
  const wanted = Date.UTC(year, month - 1, day, hour, minute);
  const shown = (instant: number) => { const at = localOf(instant, zone); return Date.UTC(at.year, at.month - 1, at.day, at.hour, at.minute); };
  const first = wanted - (shown(wanted) - wanted);
  return first - (shown(first) - wanted);
}

/** Midnight before that moment, there. */
export const startOfDay = (zone: string, now: number): number => instantOf({ ...localOf(now, zone), hour: 0, minute: 0 }, zone);

const lastDayOf = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();

/** A sentence about what is wrong with it, or null. */
export function ruleProblem({ every, at, on }: Rule): string | null {
  if (!EVERY.includes(every)) return `"every" is one of: ${EVERY.join(", ")}.`;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) return `The time is written like 08:00.`;
  if (every === "week" && !DAYS.includes(on as (typeof DAYS)[number])) return `For every week, "on" is a day such as monday.`;
  if (every === "month" && !(/^\d{1,2}$/.test(on ?? "") && Number(on) >= 1 && Number(on) <= 31)) return `For every month, "on" is the day, 1 to 31.`;
  if (every === "once") {
    const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(on ?? "");
    if (!date || Number(date[2]) < 1 || Number(date[2]) > 12 || Number(date[3]) < 1 || Number(date[3]) > lastDayOf(Number(date[1]), Number(date[2]))) return `For once, "on" is the date, like 2026-12-31.`;
  }
  return null;
}

/** The next time after `after`. Null: there is none any more. */
export function nextTime({ every, at, on }: Rule, zone: string, after: number): number | null {
  const [hour, minute] = at.split(":").map(Number);
  if (every === "hour") {
    const { minute: now } = localOf(after, zone);
    return Math.floor(after / 60_000) * 60_000 + ((minute - now + 59) % 60 + 1) * 60_000;
  }
  if (every === "once") {
    const [year, month, day] = on!.split("-").map(Number);
    const instant = instantOf({ year, month, day, hour, minute }, zone);
    return instant > after ? instant : null;
  }
  const { year, month, day } = localOf(after, zone);
  for (let ahead = 0; ahead <= 62; ahead++) {
    const date = new Date(Date.UTC(year, month - 1, day + ahead));
    const [y, m, d, weekday] = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCDay()];
    if (every === "workday" && (weekday === 0 || weekday === 6)) continue;
    if (every === "week" && DAYS[weekday] !== on) continue;
    if (every === "month" && d !== Math.min(Number(on), lastDayOf(y, m))) continue;
    const instant = instantOf({ year: y, month: m, day: d, hour, minute }, zone);
    if (instant > after) return instant;
  }
  return null;
}

const nth = (day: number) => `${day}${day % 10 === 1 && day !== 11 ? "st" : day % 10 === 2 && day !== 12 ? "nd" : day % 10 === 3 && day !== 13 ? "rd" : "th"}`;

/** "18:00" as it is said: "6:00 PM" */
export function said(time: string): string {
  const [hour, minute] = time.split(":");
  return `${Number(hour) % 12 || 12}:${minute} ${Number(hour) < 12 ? "AM" : "PM"}`;
}

/** `clock`: how "18:00" is written where it is read. */
export function ruleWords({ every, at: time, on }: Rule, clock = said): string {
  const at = clock(time);
  switch (every) {
    case "once": return `Once, on ${new Date(`${on}T12:00:00Z`).toLocaleDateString("en-US", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })} at ${at}`;
    case "hour": return `Every hour at ${time.slice(2)}`;
    case "day": return `Every day at ${at}`;
    case "workday": return `Monday to Friday at ${at}`;
    case "week": return `Every ${on![0].toUpperCase()}${on!.slice(1)} at ${at}`;
    case "month": return Number(on) > 28 ? `Every month on the ${nth(Number(on))}, or its last day, at ${at}` : `Every month on the ${nth(Number(on))} at ${at}`;
  }
}
