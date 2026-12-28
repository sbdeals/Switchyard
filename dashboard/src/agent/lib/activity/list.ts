/** The activity list as the page holds it: what the server gave so far, and what has happened since. */
import type { ActivityEntry } from "../core/types";
import type { Feed } from "./feed";

export interface List extends Feed {
  /** What came in while the page was open. */
  fresh: ReadonlySet<string>;
}

/** Newest first, each once. Of two with the same id the later one counts: an entry comes again when it ends. */
function together(...lists: readonly ActivityEntry[][]): ActivityEntry[] {
  return [...new Map(lists.flat().map((entry) => [entry.id, entry])).values()].sort((a, b) => (a.id < b.id ? 1 : -1));
}

/** What is older than the end of the list so far comes with the next page. */
const beyond = (list: List, id: string) => list.older && id < list.entries.at(-1)!.id;

/** Something happened. */
export function arrive(list: List, entry: ActivityEntry): List {
  if (beyond(list, entry.id)) return list;
  const known = list.entries.some(({ id }) => id === entry.id);
  return { ...list, entries: together(list.entries, [entry]), fresh: known ? list.fresh : new Set([...list.fresh, entry.id]) };
}

/** The next page, further back. */
export const extend = (list: List, page: Feed): List => ({ ...list, entries: together(list.entries, page.entries), older: page.older });

/** The newest page once more, after a break. If more happened than it holds, the list starts over. */
export function catchUp(list: List, page: Feed): List {
  const known = new Set(list.entries.map(({ id }) => id));
  if (!known.size || (page.older && page.entries.at(-1)!.id > list.entries[0].id)) return { ...page, fresh: new Set() };
  const part = page.entries.filter(({ id }) => !beyond(list, id));
  const news = part.filter(({ id }) => !known.has(id)).map(({ id }) => id);
  return { ...list, me: page.me, entries: together(list.entries, part), fresh: new Set([...list.fresh, ...news]) };
}

/** How many came in above the newest line that somebody has seen. Null: they are up there. */
export const newAbove = ({ entries, fresh }: List, seen: string | null): number =>
  seen === null ? 0 : entries.filter(({ id }) => id > seen && fresh.has(id)).length;

/** Days as the person who looks has them, not as the server does. */
export function byDay(entries: readonly ActivityEntry[]): { day: string; entries: ActivityEntry[] }[] {
  const days = new Map<string, ActivityEntry[]>();
  for (const entry of entries) {
    const day = new Date(entry.at).toDateString();
    const those = days.get(day);
    if (those) those.push(entry);
    else days.set(day, [entry]);
  }
  return [...days].map(([day, those]) => ({ day, entries: those }));
}

/** "Today" with its date, and further back the date with its weekday. */
export function dayName(at: number, now: number): { name: string; date: string } {
  const day = new Date(at);
  const today = new Date(now);
  const start = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  // Rounded, as a day can have 23 or 25 hours.
  const ago = Math.round((start(today) - start(day)) / 86_400_000);
  const weekday = day.toLocaleDateString(undefined, { weekday: "long" });
  const date = day.toLocaleDateString(undefined, { day: "numeric", month: "long", ...(day.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }) });
  if (ago < 2) return { name: ago < 1 ? "Today" : "Yesterday", date };
  return ago < 7 ? { name: weekday, date } : { name: date, date: weekday };
}

export const clock = (at: number): string => new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

/** The answer to "does anything need me?" */
export function needsYou(waiting: number, wrong: number): string {
  const wait = waiting === 1 ? "One thing waits for your OK" : `${waiting} things wait for your OK`;
  if (!wrong) return waiting ? `${wait}.` : "Nothing needs you right now.";
  if (!waiting) return wrong === 1 ? "One thing is wrong." : `${wrong} things are wrong.`;
  return `${wait}, and ${wrong === 1 ? "one is" : `${wrong} are`} wrong.`;
}

/** A title in three parts, with the name of its app in the middle. null: the name isn't in it. */
export function around(title: string, name: string): [string, string, string] | null {
  if (!name) return null;
  const partOfWord = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}_-]/u.test(char);
  for (let at = title.indexOf(name); at >= 0; at = title.indexOf(name, at + 1)) {
    const end = at + name.length;
    if (!partOfWord(title[at - 1]) && !partOfWord(title[end])) return [title.slice(0, at), name, title.slice(end)];
  }
  return null;
}
