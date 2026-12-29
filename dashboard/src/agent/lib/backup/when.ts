/** When a copy is due. */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** One that failed is tried again after this time, and only so often a night: a big one is hours of work. */
const AGAIN_AFTER = 3 * HOUR;
const TRIES = 2;

function clockIn(zone: string): Intl.DateTimeFormat {
  const fields = { hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" } as const;
  try {
    return new Intl.DateTimeFormat("en-US", { ...fields, ...(zone ? { timeZone: zone } : {}) });
  } catch {
    return new Intl.DateTimeFormat("en-US", fields);
  }
}

export const isZone = (zone: unknown): zone is string => {
  try { return typeof zone === "string" && zone !== "" && Boolean(new Intl.DateTimeFormat("en-US", { timeZone: zone })); } catch { return false; }
};

/** What the clock on the wall shows, as if it were universal time. */
function wall(clock: Intl.DateTimeFormat, at: number): number {
  const part = Object.fromEntries(clock.formatToParts(at).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute, part.second);
}

/** The moment at which it is `hour` o'clock on the day that is `days` after today. */
function moment(now: number, hour: number, zone: string, days: number): number {
  const clock = clockIn(zone);
  const today = wall(clock, now);
  const wanted = today - (today % DAY) + days * DAY + hour * HOUR;
  // The distance between the two clocks is not the same all year.
  let at = wanted - (wall(clock, wanted) - wanted);
  at = wanted - (wall(clock, at) - at);
  return at;
}

export function lastDue(now: number, hour: number, zone: string): number {
  const today = moment(now, hour, zone, 0);
  return today <= now ? today : moment(now, hour, zone, -1);
}

export function nextDue(now: number, hour: number, zone: string): number {
  const today = moment(now, hour, zone, 0);
  return today > now ? today : moment(now, hour, zone, 1);
}

export interface Attempt {
  startedAt: number;
  /** Everything is in it, and it could be opened. */
  good: boolean;
  /** Switchyard made it by itself. */
  night: boolean;
}

export function isDue({ now, on, hour, zone, since, attempts }: {
  now: number; on: boolean; hour: number; zone: string;
  /** Before this moment nobody expected a copy. */
  since: number;
  attempts: readonly Attempt[];
}): boolean {
  const due = lastDue(now, hour, zone);
  // What is still to come was written down with a clock that was wrong, unless this one is.
  if (!on || (due < since && since <= now)) return false;
  const later = attempts.filter(({ startedAt }) => startedAt >= due && startedAt <= now);
  if (later.some(({ good }) => good)) return false;
  const tried = later.filter(({ night }) => night);
  return tried.length < TRIES && tried.every(({ startedAt }) => now - startedAt >= AGAIN_AFTER);
}
