/**
 * How often the apps are opened, from the numbers of the router (Traefik). It
 * counts everything since its own start; Switchyard reads that regularly and
 * keeps the difference for every minute of the last 24 hours, also across a
 * restart if there is a store.
 *
 * Traefik only gives its numbers to programs inside its own container (see
 * scripts/lib.sh), so they are read there. TRAEFIK_METRICS_URL names another
 * address, for a Traefik that Switchyard did not set up.
 */
import "server-only";
import { readTraefikMetrics } from "./docker";
import { domainsOf } from "./gateway/workspace";
import { readTraffic, storeEnabled, TRAFFIC_KEPT_MS, writeTraffic, type TrafficRow } from "./store";
import { every } from "./watch/every";
import { watch } from "./watch/memory";
import { forgetVisit, ownVisits } from "./watch/own-visits";

const READ_MS = 20_000;
const MINUTE = 60_000;
/** More points than that don't make a chart clearer. */
const MOST_POINTS = 120;

const KINDS = ["c2xx", "c3xx", "c4xx", "c5xx"] as const;

/** What went through the router. `seconds`: how long all answers took together. `times`: how many took at most that many seconds. */
interface Sums extends Record<(typeof KINDS)[number], number> {
  ingress: number;
  egress: number;
  seconds: number;
  times: Record<string, number>;
}

/** Everything is null for a time in which nobody looked. */
export interface HttpPoint extends Record<(typeof KINDS)[number] | "ingress" | "egress" | "total", number | null> {
  ts: number;
  /** How long an answer took on average, in milliseconds. null when nobody came. */
  ms: number | null;
  /** 19 of 20 answers took at most that long. The router only tells a few times apart; Infinity (null in JSON) is longer than all of them. */
  within: number | null;
}

export interface HttpMetrics {
  /** false: the router can't be read. */
  available: boolean;
  /** The first moment that is known. */
  since: number | null;
  /** All of the time that was asked for, in one. */
  whole: HttpPoint | null;
  points: HttpPoint[];
}

interface Traffic {
  /** What the router had counted at the last look, by its own name for an app. */
  counted: Map<string, Sums> | null;
  /** By that name and minute. Those of "" were looked at: no traffic then is a zero and not a gap. */
  minutes: Map<string, Map<number, Sums>>;
  loaded: boolean;
  /** Minutes from here on may still have to be written down. */
  unsaved: number;
}

const g = globalThis as unknown as { __switchyardTraffic?: Traffic };

const nothing = (): Sums => ({ ingress: 0, egress: 0, seconds: 0, c2xx: 0, c3xx: 0, c4xx: 0, c5xx: 0, times: {} });
const requests = (sums: Sums) => KINDS.reduce((sum, kind) => sum + sums[kind], 0);
const minuteOf = (at: number) => Math.floor(at / MINUTE) * MINUTE;

/** `to` grows by `more`. */
function add(to: Sums, more: Sums, times = 1): Sums {
  for (const key of [...KINDS, "ingress", "egress", "seconds"] as const) to[key] = Math.max(0, to[key] + times * more[key]);
  for (const le in more.times) to.times[le] = Math.max(0, (to.times[le] ?? 0) + times * more.times[le]);
  return to;
}

const LABEL_RE = /(\w+)="((?:[^"\\]|\\.)*)"/g;

/** Parse a metric line into name/labels/value, or null for comments/blanks. */
function parseLine(line: string): { name: string; labels: Record<string, string>; value: number } | null {
  if (!line || line[0] === "#") return null;
  const braceOpen = line.indexOf("{");
  let name: string;
  let labelsStr = "";
  let rest: string;
  if (braceOpen === -1) {
    const sp = line.indexOf(" ");
    if (sp === -1) return null;
    name = line.slice(0, sp);
    rest = line.slice(sp + 1);
  } else {
    name = line.slice(0, braceOpen);
    const braceClose = line.indexOf("}", braceOpen);
    if (braceClose === -1) return null;
    labelsStr = line.slice(braceOpen + 1, braceClose);
    rest = line.slice(braceClose + 1);
  }
  const value = parseFloat(rest.trim().split(/\s+/)[0]);
  if (Number.isNaN(value)) return null;
  const labels: Record<string, string> = {};
  if (labelsStr) {
    LABEL_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = LABEL_RE.exec(labelsStr))) labels[m[1]] = m[2];
  }
  return { name, labels, value };
}

/** What the router has counted so far, by its name for an app. */
function countedIn(text: string): Map<string, Sums> {
  const found = new Map<string, Sums>();
  for (const line of text.split("\n")) {
    if (!line.startsWith("traefik_service_")) continue;
    const { name, labels, value } = parseLine(line) ?? {};
    if (!labels?.service || value === undefined) continue;
    let sums = found.get(labels.service);
    if (!sums) found.set(labels.service, (sums = nothing()));
    // 101 is a connection that stays open and counts when it ends. How long it stayed says nothing about the answers.
    const lasting = labels.code === "101";
    const kind = lasting ? "c2xx" : KINDS.find((one) => one[1] === labels.code?.[0]);
    if (name === "traefik_service_requests_total" && kind) sums[kind] += value;
    else if (name === "traefik_service_requests_bytes_total") sums.ingress += value;
    else if (name === "traefik_service_responses_bytes_total") sums.egress += value;
    else if (lasting) continue;
    else if (name === "traefik_service_request_duration_seconds_sum") sums.seconds += value;
    else if (name === "traefik_service_request_duration_seconds_bucket" && labels.le) sums.times[labels.le] = (sums.times[labels.le] ?? 0) + value;
  }
  return found;
}

/** What came since the last look. A router that was started again counts from zero. */
function newSince(before: Sums | undefined, now: Sums): Sums {
  const fresh = structuredClone(now);
  return !before || requests(now) < requests(before) ? fresh : add(fresh, before, -1);
}

/** The router names an app "<its name in Dokploy>-service-1@file" or "<…>-12-websecure@docker". */
const isOf = (name: string, appName: string) => name.startsWith(`${appName}-`);

function withoutOwnVisits(name: string, sums: Sums): Sums {
  const app = [...watch().apps.values()].find(({ service }) => isOf(name, service.appName));
  const hosts = new Set(app && domainsOf(app.service).map(({ host }) => host));
  for (const visit of ownVisits()) {
    const kind = `c${Math.floor(visit.status / 100)}xx` as (typeof KINDS)[number];
    if (!hosts.has(visit.host) || !sums[kind]) continue;
    forgetVisit(visit);
    add(sums, { ...nothing(), [kind]: 1, egress: visit.bytes, seconds: visit.ms / 1000, times: Object.fromEntries(Object.keys(sums.times).filter((le) => visit.ms / 1000 <= secondsOf(le)).map((le) => [le, 1])) }, -1);
  }
  return requests(sums) ? sums : nothing();
}

async function readMetrics(): Promise<string> {
  const url = process.env.TRAEFIK_METRICS_URL;
  if (!url) return readTraefikMetrics();
  const res = await fetch(url, { signal: AbortSignal.timeout(4_000), cache: "no-store" });
  if (!res.ok) throw new Error(`status ${res.status}`);
  return res.text();
}

function put(t: Traffic, name: string, minute: number, sums: Sums): void {
  let minutes = t.minutes.get(name);
  if (!minutes) t.minutes.set(name, (minutes = new Map()));
  minutes.set(minute, add(minutes.get(minute) ?? nothing(), sums));
}

async function look(t: Traffic): Promise<void> {
  const now = countedIn(await readMetrics());
  const minute = minuteOf(Date.now());
  put(t, "", minute, nothing());
  // What the router counted before the first look has no time.
  if (t.counted) for (const [name, sums] of now) {
    const fresh = withoutOwnVisits(name, newSince(t.counted.get(name), sums));
    if (requests(fresh)) put(t, name, minute, fresh);
  }
  t.counted = now;
  for (const [name, minutes] of t.minutes) {
    for (const at of minutes.keys()) if (at < minute - TRAFFIC_KEPT_MS) minutes.delete(at);
    if (!minutes.size) t.minutes.delete(name);
  }
}

async function save(t: Traffic): Promise<void> {
  if (!storeEnabled()) return;
  if (!t.loaded) {
    // Without the older numbers, a minute that both know would be overwritten.
    const rows = await readTraffic(Date.now() - TRAFFIC_KEPT_MS);
    if (!rows) return;
    for (const { service, ts, sums } of rows) put(t, service, ts, sums as Sums);
    t.loaded = true;
  }
  const rows: TrafficRow[] = [...t.minutes].flatMap(([service, minutes]) => [...minutes].filter(([ts]) => ts >= t.unsaved).map(([ts, sums]) => ({ service, ts, sums })));
  if (await writeTraffic(rows)) t.unsaved = minuteOf(Date.now());
}

/** Starts with the server, once. */
export function startTraffic(): void {
  if (g.__switchyardTraffic) return;
  const t: Traffic = (g.__switchyardTraffic = { counted: null, minutes: new Map(), loaded: false, unsaved: minuteOf(Date.now()) });
  every(READ_MS, "the numbers of the router", () => look(t).finally(() => save(t)));
}

const secondsOf = (le: string) => (le === "+Inf" ? Infinity : Number(le));

function pointOf(ts: number, sums: Sums | undefined): HttpPoint {
  if (!sums) return { ts, ingress: null, egress: null, c2xx: null, c3xx: null, c4xx: null, c5xx: null, total: null, ms: null, within: null };
  const { times, seconds, ...rest } = sums;
  const timed = times["+Inf"] ?? 0;
  const enough = Object.keys(times).filter((le) => times[le] >= 0.95 * timed).map(secondsOf);
  return { ts, ...rest, total: requests(sums), ms: timed ? (1000 * seconds) / timed : null, within: timed ? 1000 * Math.min(...enough) : null };
}

/** The same for a question instead of a chart: what came since a moment, and in which minutes. */
export function trafficSince(appName: string, from: number): Omit<HttpMetrics, "points"> & { minutes: { at: number; total: number }[] } {
  const t = g.__switchyardTraffic;
  const looked = t?.minutes.get("");
  if (!t || !looked?.size) return { available: false, since: null, whole: null, minutes: [] };
  const whole = nothing();
  const minutes = new Map<number, number>();
  for (const [name, known] of t.minutes) if (isOf(name, appName)) for (const [at, sums] of known) {
    if (at < minuteOf(from)) continue;
    add(whole, sums);
    minutes.set(at, (minutes.get(at) ?? 0) + requests(sums));
  }
  return {
    available: true, since: Math.min(...looked.keys()), whole: pointOf(from, whole),
    minutes: [...minutes].map(([at, total]) => ({ at, total })).sort((a, b) => a.at - b.at),
  };
}

export function getHttpMetrics(appName: string, rangeMinutes: number): HttpMetrics {
  const t = g.__switchyardTraffic;
  const looked = t?.minutes.get("");
  if (!t || !looked?.size) return { available: false, since: null, whole: null, points: [] };
  const step = Math.ceil(rangeMinutes / MOST_POINTS) * MINUTE;
  const from = Math.floor((Date.now() - rangeMinutes * MINUTE) / step) * step;
  const steps = new Map<number, Sums>();
  const whole = nothing();
  const collect = (minutes: Map<number, Sums>) => {
    for (const [minute, sums] of minutes) {
      if (minute < from) continue;
      const ts = Math.floor(minute / step) * step;
      steps.set(ts, add(steps.get(ts) ?? nothing(), sums));
      add(whole, sums);
    }
  };
  collect(looked);
  for (const [name, minutes] of t.minutes) if (isOf(name, appName)) collect(minutes);
  const points: HttpPoint[] = [];
  for (let ts = from; ts <= Date.now(); ts += step) points.push(pointOf(ts, steps.get(ts)));
  return { available: true, since: Math.min(...looked.keys()), whole: pointOf(from, whole), points };
}
