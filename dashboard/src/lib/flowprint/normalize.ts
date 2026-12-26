import { MAX_EVENTS, type FlowEvent } from "./types";

/** Only static guidance and row numbers may cross the API error boundary. */
export class InputError extends Error {}

const hidden = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\uFFFD]/u;

// Reject free-form notes, URLs, addresses and common credential formats. The
// selected column must still be a public stage label, never confidential data.
function isLabel(stage: string): boolean {
  return stage.length > 0 && stage.length <= 48 &&
    /^[\p{L}\p{N}\p{M} _.,'"’()&+%/–—-]+$/u.test(stage) &&
    /[\p{L}\p{N}]/u.test(stage) &&
    !/^[+\-]|\/\/|\w\.\p{L}{2,}\b|\d{12}|[a-z0-9_-]{24}/iu.test(stage) &&
    !/\b(?:bearer |basic |gh[pousr]_|github_pat_|sk[-_]|rk_(?:test|live)_|a[ks]ia[0-9a-z]{16}|xox[a-z]-|eyJ[a-z0-9_-]{6})/i.test(stage);
}

// Parse a calendar day separately so JS cannot silently roll Feb 30 into March.
// Missing zones mean UTC in both CSV and Postgres, regardless of the user's zone.
function timestamp(input: string): number {
  const parts = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,9}))?)?(?:Z|([+-])(\d\d)(?::?(\d\d))?)?)?$/i.exec(input);
  if (!parts) return NaN;
  const [, day, hour = "0", minute = "0", second = "0", fraction = "", sign, zh = "0", zm = "0"] = parts;
  const midnight = new Date(day + "T00:00:00Z");
  if (day.startsWith("0000") || !Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== day ||
      +hour > 23 || +minute > 59 || +second > 59 || +zm > 59 || +zh * 60 + +zm > 14 * 60) return NaN;
  const offset = (sign === "-" ? -1 : 1) * (+zh * 60 + +zm);
  const ms = Number(fraction.slice(0, 3).padEnd(3, "0"));
  return midnight.getTime() + ((+hour * 60 + +minute - offset) * 60 + +second) * 1000 + ms;
}

/** Shared boundary for CSV and Postgres. Each row is [case ID, stage, time]. */
export function normalizeRows(rows: (string | null)[][]): FlowEvent[] {
  if (rows.length > MAX_EVENTS) throw new InputError("Choose at most 10,000 events.");
  const cases = new Map<string, { alias: string; times: Set<number> }>();
  const stages = new Set<string>();
  const events = rows.map((row, i) => {
    const hint = `Data row ${i + 1}`;
    const [id, label, time] = row;
    if (row.length !== 3 || !id?.trim() || id.length > 256 || hidden.test(id)) {
      throw new InputError(`${hint} needs a case ID of 1 to 256 visible characters.`);
    }
    const stage = label?.trim() ?? "";
    if (!label || hidden.test(label) || !isLabel(stage)) {
      throw new InputError(`${hint} needs a short, public stage name of up to 48 characters. Remove links, secrets and special symbols.`);
    }
    stages.add(stage);
    if (stages.size > 40) throw new InputError("Use a column with at most 40 distinct stages.");
    const at = time && !hidden.test(time) ? timestamp(time.trim()) : NaN;
    if (!Number.isFinite(at)) {
      throw new InputError(`${hint} needs a valid ISO timestamp like 2026-01-21T12:45:00Z.`);
    }
    let item = cases.get(id);
    if (!item) {
      item = { alias: "#" + String(cases.size + 1).padStart(4, "0"), times: new Set() };
      cases.set(id, item);
    }
    if (item.times.size >= 32) throw new InputError(`${hint} exceeds the limit of 32 events per case.`);
    if (item.times.has(at)) {
      throw new InputError(`${hint} repeats a time in this case. Use distinct timestamps at least one millisecond apart.`);
    }
    item.times.add(at);
    return { id: item.alias, stage, at };
  });
  if (events.length === cases.size) {
    throw new InputError("Choose a case ID that repeats across at least two events.");
  }
  return events;
}
