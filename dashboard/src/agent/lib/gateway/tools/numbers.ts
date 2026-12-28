/** How busy an app is. The page draws it, an assistant says it. */
import "server-only";
import { startOfDay } from "../../assistant/when";
import { ownerZone } from "../../assistant/schedules";
import { memorySize } from "../../../components/shell/words";
import { readServiceStats } from "../../docker";
import type { Service } from "../../dokploy";
import { queryMetrics } from "../../store";
import { trafficSince } from "../../traefik-metrics";
import { tool } from "../registry";
import { domainsOf, findApp, targetOf, visible } from "../workspace";

const HOUR = 60 * 60_000;
type Time = "today" | "hour" | "day";
const WORDS: Record<Time, string> = { today: "today since midnight", hour: "in the last hour", day: "in the last 24 hours" };
const SHORT: Record<Time, string> = { today: "today", hour: "in the last hour", day: "in 24 hours" };

const NOT_PEOPLE = "A request isn't a person: one look at a page is often several requests (the page, its pictures). Nobody counts people, so don't call them people.";

/** The 24 hours begin with a full hour, so that none comes twice. */
const from = (time: Time, now: number): number =>
  time === "today" ? startOfDay(ownerZone(), now) : time === "hour" ? now - HOUR : Math.floor((now - 23 * HOUR) / HOUR) * HOUR;

const many = (count: number, what: string) => `${count.toLocaleString("en-US")} ${what}${count === 1 ? "" : "s"}`;
const percent = (value: number) => `${value >= 10 ? Math.round(value) : Number(value.toFixed(1))}%`;
const milliseconds = (value: number) => (value >= 1000 ? `${Number((value / 1000).toFixed(1))} s` : value > 0 && value < 1 ? "under 1 ms" : `${Math.round(value)} ms`);
const onTheClock = (at: number, minutes = false) =>
  new Date(at).toLocaleTimeString("en-US", { hour: "numeric", ...(minutes ? { minute: "2-digit" } : {}), timeZone: ownerZone() }).replace(/\s/g, " ");

function byHour(minutes: { at: number; total: number }[]): string {
  const hours = new Map<string, number>();
  for (const { at, total } of minutes) if (total) hours.set(onTheClock(at), (hours.get(onTheClock(at)) ?? 0) + total);
  return [...hours].map(([hour, total]) => `${hour} ${total}`).join(", ");
}

function requestsOf(service: Service, time: Time, now: number): { lines: string[]; short: string } {
  if (!domainsOf(service).length) return { lines: ["Requests: it has no web address, so there are none to count."], short: "it has no web address" };
  const start = from(time, now);
  const { available, since, whole, minutes } = trafficSince(service.appName, start);
  if (!available || !whole) return { lines: ["Requests: UNKNOWN, because the router can't be asked right now."], short: "its requests are unknown" };
  const total = whole.total ?? 0;
  const errors = whole.c5xx ?? 0;
  const late = since !== null && since > start + 60_000 ? ` Known only since ${onTheClock(since, true)}, nothing was counted before.` : "";
  const hours = time === "hour" ? "" : byHour(minutes);
  return {
    short: total ? `${many(total, "request")} ${SHORT[time]}` : `no requests ${SHORT[time]}`,
    lines: [
      total ? `Requests: ${total}. ${NOT_PEOPLE}${late}` : `Requests: none${late && `.${late}`}`,
      ...(total ? [`Errors: ${errors ? `${errors} of ${total} (${percent((100 * errors) / total)}). read_logs shows what went wrong.` : "none"}`] : []),
      ...(whole.c4xx ? [`Not found or refused: ${whole.c4xx}`] : []),
      ...(whole.ms === null ? [] : [`An answer took ${milliseconds(whole.ms)} on average${whole.within !== null && whole.within !== Infinity ? `, and 19 of 20 took at most ${milliseconds(whole.within)}` : ""}.`]),
      ...(hours ? [`Requests by hour: ${hours}`] : []),
    ],
  };
}

async function whatItUses(service: Service, time: Time, now: number): Promise<string[]> {
  const [{ status, sample }, kept] = await Promise.all([
    readServiceStats(service.appName, new Set([service.appName])),
    queryMetrics(service.appName, from(time, now), now).catch(() => []),
  ]);
  if (status === "not-running") return ["It isn't running, so it uses nothing right now."];
  if (!sample) return ["Processor and memory: UNKNOWN right now."];
  const line = (what: string, value: number | null, before: (number | null)[], words: (value: number) => string, average: boolean, unit = "") => {
    const known = [...before, value].filter((one): one is number => one !== null);
    if (value === null) return `${what}: UNKNOWN right now`;
    const middle = before.length ? before.reduce<number>((sum, one) => sum + (one ?? 0), 0) / before.length : null;
    return `${what}: ${words(value)}${unit} now${middle === null ? "" : `${average ? `, ${words(middle)} on average` : ""}, ${words(Math.max(...known))} at most`}`;
  };
  return [
    line("Processor", sample.cpu, kept.map(({ cpu }) => cpu), percent, true, " of one core"),
    line("Memory", sample.memUsed, kept.map(({ memUsed }) => memUsed), memorySize, false),
  ];
}

const appNumbers = tool<{ app?: string; time?: Time }>({
  name: "app_numbers", title: "See how busy an app is", risk: "look",
  description: "Shows how busy an app is: how often its website was asked for, at which hours, errors, how fast it answers, and the processor and memory it uses. Use it for questions about visitors and traffic. Without app it compares all apps.",
  input: {
    type: "object",
    properties: {
      app: { type: "string", description: "Name of the app, as list_apps shows it. Leave it out to compare all", maxLength: 120 },
      time: { type: "string", enum: ["today", "hour", "day"], description: "Default today. day means the last 24 hours; nothing older is kept" },
    },
  },
  doing: ({ app }) => (app ? `Looking at the numbers of ${app}` : "Comparing the numbers of your apps"),
  run: async ({ app, time = "today" }, { actor }) => {
    const now = Date.now();
    if (app) {
      const service = await findApp(app, actor);
      const { lines, short } = requestsOf(service, time, now);
      return {
        ok: true, target: targetOf(service), summary: `Looked at the numbers of ${service.name}: ${short}`,
        text: [`${service.name}, ${WORDS[time]}:`, ...lines, ...(await whatItUses(service, time, now))].join("\n"),
      };
    }
    const { services } = await visible(actor);
    if (!services.length) return { ok: true, summary: "Looked at your apps: there are none yet", text: "There are no apps yet." };
    const rows = services.map((service) => {
      const { available, whole } = domainsOf(service).length ? trafficSince(service.appName, from(time, now)) : { available: true, whole: null };
      const total = whole?.total ?? 0;
      const words = !available ? "UNKNOWN, because the router can't be asked right now" : !whole ? "no web address, so nothing to count" : !total ? "no requests"
        : [many(total, "request"), whole.c5xx ? many(whole.c5xx, "error") : "no errors", ...(whole.ms === null ? [] : [`${milliseconds(whole.ms)} per answer on average`])].join(", ");
      return { total: whole ? total : -1, line: `- ${service.name}: ${words}` };
    }).sort((a, b) => b.total - a.total);
    return {
      ok: true, summary: `Compared the numbers of your ${services.length === 1 ? "app" : `${services.length} apps`}`,
      text: [`All apps, ${WORDS[time]}. ${NOT_PEOPLE}`, ...rows.map(({ line }) => line), "Name one app to see its hours, processor and memory."].join("\n"),
    };
  },
});

export const numberTools = [appNumbers];
