/** The visits of the assistant's computer, told so that a person can read them. */
import type { ComputerInfo } from "../assistant/types";

export interface Site { host: string; allowed: boolean; reason: string; times: number; last: number }
export interface Day { sites: Site[] }

/** Sites that nobody asked for. Whoever looks here to see whether something goes out should know what that is. */
export const KNOWN: Readonly<Record<string, string>> = {
  "models.dev": "A public list of AI models. The assistant’s own program reads it now and then, and sends nothing of yours.",
};

/** One line per site and day, the last visit first. `visits` come newest first. */
export function sitesByDay(visits: ComputerInfo["visits"], zone: string): Day[] {
  const dayOf = calendar(zone);
  const days = new Map<string, Map<string, Site>>();
  for (const { at, host, allowed, reason } of visits) {
    const day = dayOf(at);
    if (!days.has(day)) days.set(day, new Map());
    const sites = days.get(day)!;
    const key = JSON.stringify([host, allowed, reason]);
    const site = sites.get(key);
    if (site) site.times++;
    else sites.set(key, { host, allowed, reason, times: 1, last: at });
  }
  return [...days.values()].map((sites) => ({ sites: [...sites.values()] }));
}

/** The day belongs to the person who looks, not to the server. */
function calendar(timeZone: string): (at: number) => string {
  const format = (zone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, dateStyle: "short" });
  let formatter: Intl.DateTimeFormat;
  try { formatter = format(timeZone); } catch { formatter = format("UTC"); }
  return (at) => formatter.format(at);
}
