/** Which apps there are, how they are, and who can reach them. */
import "server-only";
import { onTheInternet } from "../auto-domains";
import { runningJob } from "../core/jobs";
import { newestDeployment } from "../deployment-commit";
import { readRunState, type RunState } from "../docker-tasks";
import { withSystemSession, type AppDomain, type Service } from "../dokploy";
import { reachOf } from "../gateway/places";
import { domainsOf, systemWorkspace } from "../gateway/workspace";
import { appOf, listContainers } from "../labels";
import { resolveServiceState } from "../service-meta";
import { openDoors, walledProjects } from "../walls/state";
import type { AppHealth } from "../watch-types";
import { docker, within } from "./docker";
import { closeIncident, notOver } from "./incidents";
import { beEager, tellPages, watch, type WatchedApp } from "./memory";
import { forget, see, seen } from "./seen";

/** What goes wrong this soon after a change is left to whoever made it. */
export const SETTLE_MS = 2 * 60_000;
/** Whoever freezes or stops a part of an app, as for a copy of its saved data, knows that its page is away. After that it was forgotten, unless Switchyard itself is still at it. */
const HOLD_MS = 10 * 60_000;
/** Everything starts at once when the computer is switched on. */
const WARM_UP_MS = 5 * 60_000;

/** "busy": being updated, or starting. "down": it should run, but doesn't. */
export function conditionOf(service: Service): "up" | "off" | "busy" | "down" {
  const state = resolveServiceState(service.status, service.runtime, service);
  if (state === "running" || state === "degraded") return "up";
  if (state === "stopped" || state === "idle") return "off";
  return state === "not-running" || state === "error" ? "down" : "busy";
}

/** When its newest version came. */
export function deployedAt({ deployments }: Service): number {
  const newest = newestDeployment(deployments ?? []);
  return newest ? Date.parse(newest.finishedAt ?? newest.createdAt) || 0 : 0;
}

/** When somebody updated, started or stopped it the last time. */
export const lastChange = ({ changedAt, service }: WatchedApp): number => Math.max(changedAt, deployedAt(service));

/** Somebody stopped a part of it by hand since its newest version came, and hasn't started it again. */
export const isPartlyOff = ({ service }: WatchedApp): boolean => (seen(service.id).off ?? 0) > deployedAt(service);

/** Since when somebody holds a part of it. 0: nobody does. */
export const heldSince = (app: WatchedApp): number => app.frozenSince || (isPartlyOff(app) ? seen(app.service.id).off! : 0);

const isPuttingBack = (): boolean => runningJob("restore") !== null;

export function isHeld(app: WatchedApp): boolean {
  const since = heldSince(app);
  return since > 0 && (Date.now() < since + HOLD_MS || isPuttingBack() || runningJob("backup") !== null);
}

/** While something of it is put back or its wall moves, what it needs can be away. Whoever does that looks at the pages at the end. */
export const isLeftAlone = (app: WatchedApp): boolean => isHeld(app) || isPuttingBack() || runningJob("walls", app.service.projectId) !== null;

export function isWarmingUp(): boolean {
  const { uptime } = watch().machine;
  return uptime !== null && uptime * 1000 < WARM_UP_MS;
}

export const isBeingUpdated = ({ service }: WatchedApp): boolean =>
  ["deploying", "queued"].includes(resolveServiceState(service.status, service.runtime, service));

/** Before that, somebody works on it or the computer has just started. Only what goes wrong later is an incident. */
export const isSettled = (app: WatchedApp): boolean =>
  conditionOf(app.service) !== "busy" && !isWarmingUp() && !isLeftAlone(app) && Date.now() >= lastChange(app) + SETTLE_MS;

const addressOf = (address: AppDomain | null) => (address ? `${address.https} ${address.host} ${address.path ?? "/"}` : "");

function start(service: Service, address: AppDomain | null): WatchedApp {
  return {
    service, address, page: null, checkedAt: 0, nextAt: Date.now(), eagerUntil: 0, asking: false, good: 0, goodSince: 0, bad: 0, badSince: 0, fineAt: 0,
    changedAt: 0, frozenSince: 0, downSince: 0, downAt: 0, missing: [], unknown: false, sick: null, notedAt: 0,
  };
}

export const appCalled = (name: string | undefined): WatchedApp | undefined => [...watch().apps.values()].find(({ service }) => service.appName === name);

/** The containers in this state, by app. null: Docker doesn't say. */
async function containersThatAre(filters: Record<string, string[]>): Promise<Map<string, string> | null> {
  const list = await within(listContainers(docker, { filters })).catch(() => null);
  return list && new Map(list.flatMap(({ Id, Labels }) => { const place = appOf(Labels); return place ? [[place.app, Id]] : []; }));
}

/** How this app, or this part of it, runs and ended. null: Docker doesn't say. */
export const runOf = (service: Service, part?: string | null): Promise<RunState | null> => within(readRunState({
  kind: service.kind, appName: service.appName, composeType: service.kind === "compose" ? service.composeType : null, part: part ?? undefined,
})).catch(() => null);

/** Those of its missing parts that were meant to stay on. A helper for one time that failed is no reason for an alarm. */
async function partsMissing(service: Service): Promise<string[]> {
  const missing = service.runtime?.missing ?? [];
  const runs = await Promise.all(missing.map((part) => runOf(service, part)));
  return missing.filter((_, i) => !runs[i]?.once);
}

/** Loads the list and compares it with what was known. */
export async function lookAtApps(maxAgeMs = 5_000): Promise<void> {
  const w = watch();
  const [{ services }, sick, frozen, walled, doors] = await Promise.all([
    systemWorkspace({ maxAgeMs }),
    // Their own health check fails. Swarm replaces them; everywhere else they stay like that.
    containersThatAre({ health: ["unhealthy"], status: ["running"] }), containersThatAre({ status: ["paused"] }),
    withSystemSession(walledProjects).catch(() => w.walled), withSystemSession(openDoors).catch(() => w.doors),
  ]);
  const missing = new Map(await Promise.all(services.map(async (service) => [service.id, await partsMissing(service)] as const)));
  const now = Date.now();
  w.lookedAt = now;
  let news = JSON.stringify([w.walled, w.doors]) !== JSON.stringify([walled, doors]);
  Object.assign(w, { walled, doors });
  for (const found of services) {
    let app = w.apps.get(found.id);
    const unknown = !found.runtime && !found.serverId;
    const service = unknown ? { ...found, runtime: app?.service.runtime } : found;
    const address = service.serverId ? null : domainsOf(service)[0] ?? null;
    if (!app || addressOf(app.address) !== addressOf(address)) {
      if (app) closeIncident(`page:${service.id}`, `“${service.name}” has ${address ? "another address now" : "no address anymore"}`);
      // All of it runs, so somebody started it again while Switchyard was off.
      else if (seen(service.id).off && service.runtime?.running && service.runtime.running === service.runtime.total) see(service.id, { off: 0 });
      app = { ...start(service, address), changedAt: app?.changedAt ?? 0, downAt: app?.downAt ?? 0, notedAt: app?.notedAt ?? 0 };
      w.apps.set(service.id, app);
    } else if (deployedAt(app.service) !== deployedAt(service)) beEager(app);
    const before = conditionOf(app.service);
    Object.assign(app, { service, address, unknown });
    const condition = conditionOf(service);
    news ||= before !== condition;
    if (frozen?.has(service.appName)) app.frozenSince ||= now;
    else if (frozen && app.frozenSince) {
      Object.assign(app, { frozenSince: 0, changedAt: now });
      beEager(app);
    }
    if (sick) app.sick = sick.get(service.appName) ?? null;
    // Whoever stopped a part by hand knows that it is off.
    app.missing = heldSince(app) ? [] : missing.get(service.id)!;
    if (condition === "up" && !unknown && !app.missing.length) see(service.id, { ran: true });
    if ((condition === "down" && service.runtime) || app.sick || app.missing.length) {
      app.downSince ||= now;
      app.downAt = now;
    } else app.downSince = 0;
  }
  const there = new Set(services.map(({ id }) => id));
  for (const id of w.apps.keys()) if (!there.has(id)) w.apps.delete(id);
  forget((id) => there.has(id));
  dropWhatNobodyMinds();
  if (news) tellPages();
}

/** Before an alarm: perhaps somebody has just put it right. When Dokploy is away, nobody can have, and what was known counts. */
export const lookOnceMore = (): Promise<void> => within(lookAtApps(1_000), 10_000).catch(() => {});

/** An app that was deleted or stopped on purpose has no trouble any more. */
function dropWhatNobodyMinds(): void {
  for (const { kind, fingerprint, targetId, targetName } of notOver()) {
    if (!targetId || !["crash", "page", "memory", "certificate"].includes(kind)) continue;
    const app = watch().apps.get(targetId);
    if (!app) closeIncident(fingerprint, `“${targetName}” was deleted`);
    else if (conditionOf(app.service) === "off") closeIncident(fingerprint, `“${targetName}” was stopped`);
    else if (kind === "certificate" && !domainsOf(app.service).some(({ https, host }) => https && fingerprint === `certificate:${host}`)) {
      closeIncident(fingerprint, `“${targetName}” doesn't use that address anymore`);
    }
  }
}

/** The widest circle that can open one of its addresses or ports. */
function reachNow(service: Service): AppHealth["reach"] {
  const places = new Set(domainsOf(service).map(({ host }) => reachOf(host)));
  for (const { here } of watch().doors.filter(({ id }) => id === service.id)) places.add(here ? "computer" : onTheInternet() ? "internet" : "home");
  return places.has("internet") ? "public" : places.has("home") ? "home" : places.has("computer") ? "computer" : "inside";
}

/** null: nobody has looked yet, or it is off. */
export function healthOf(app: WatchedApp): AppHealth | null {
  const { service, address, page, checkedAt } = app;
  if (conditionOf(service) === "off" || (address && !page)) return null;
  return {
    serviceId: service.id, reach: reachNow(service), ...(isHeld(app) && { held: true }), ...(isPartlyOff(app) && { stopped: true }),
    page: page && {
      url: page.url, ok: page.ok, status: page.status, ms: page.status === null ? null : page.ms, checkedAt,
      ...(page.state !== "opens" && { problem: page.state === "no-router" ? "No address works right now." : `Its page ${page.words}.` }),
      ...(!page.ok && !isSettled(app) && { settling: true }),
    },
  };
}
