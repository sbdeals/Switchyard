import type { CopyTest, CopyView } from "@/agent/lib/backup/types";
import { ago, nextTimeText } from "@/agent/components/shell/words";

const DAY = 86_400_000;

/** "today at 3:00 AM", "yesterday at 3:00 AM", "Thursday, Dec 24 at 3:00 AM", in another year with that, on the clock of that place. */
export function copyTime(at: number, now: number, timeZone: string, locale?: string): string {
  const day = (instant: number) => new Date(instant).toLocaleDateString("en-CA", { timeZone });
  const yesterday = day(at) === new Date(Date.parse(`${day(now)}T12:00:00Z`) - DAY).toISOString().slice(0, 10);
  if (!yesterday && day(at).slice(0, 4) === day(now).slice(0, 4)) return nextTimeText(at, now, timeZone, locale);
  const date = yesterday ? "yesterday" : new Date(at).toLocaleDateString(locale, { weekday: "long", day: "numeric", month: "short", year: "numeric", timeZone });
  return `${date} at ${new Date(at).toLocaleTimeString(locale, { timeStyle: "short", timeZone })}`;
}

export const AHEAD = "This date is still to come. The clock of this computer was wrong then, or it is wrong now.";

export function testText(test: CopyTest | null, now: number): { good: boolean | null; text: string } {
  if (!test) return { good: null, text: "Not tested yet" };
  if (test.state === "skipped") return { good: null, text: "Not tested, because there wasn't enough room to open it" };
  if (test.state === "failed") return { good: false, text: test.what ? `The test failed: “${test.what}” couldn't be opened` : "The test failed: it is damaged" };
  return { good: true, text: `Tested: put back and opened, ${ago(test.at, now)}` };
}

const many = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

/** What the test opened. In a copy of everything, Switchyard's own notes and Dokploy's are among it. */
export function testedWhat({ servers, tables, files }: CopyTest, whole: boolean): string {
  const what = [servers && `${many(servers, "database")} with ${many(tables, "table")}`, files && many(files, "database file")].filter(Boolean).join(" and ");
  return what && `${what} opened for the test${whole ? ", Switchyard’s own among them" : ""}`;
}

/** Why there is such a copy, if it isn't a usual one. */
export function copyReason({ reason, only, choices }: Pick<CopyView, "reason" | "only" | "choices">): string {
  if (reason !== "before") return reason === "owner" ? "made by hand" : "";
  const names = only.map((app) => `“${choices.find((one) => one.app === app)?.name ?? app}”`);
  return `how ${names.length ? names.join(" and ") : "everything"} ${names.length > 1 ? "were" : "was"} before something was put back`;
}

export const andList = (names: readonly string[]): string => names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
