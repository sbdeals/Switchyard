/**
 * Apps that stop by themselves. Docker tells when a program ends, but not
 * whether somebody wanted that: before a stop on purpose it sends the program a
 * signal ("kill"), before a crash it doesn't. The exit code proves nothing.
 */
import "server-only";
import { memorySize } from "../../components/shell/words";
import { list as named, moment } from "../backup/words";
import { recordActivity } from "../core/activity";
import { SYSTEM } from "../core/actor";
import { whyItStopped, WORKED_MS } from "../docker-tasks";
import { targetOf } from "../gateway/workspace";
import { appOf, trueLabels } from "../labels";
import { isBreakdown } from "../watch-types";
import { appCalled, conditionOf, isBeingUpdated, isLeftAlone, isPartlyOff, isSettled, isWarmingUp, lastChange, lookOnceMore, runOf, SETTLE_MS } from "./apps";
import { docker } from "./docker";
import { evidence, lastMoments } from "./evidence";
import { closeIncident, markMended, notOver, openIncident, PROOF_MS, type Trouble } from "./incidents";
import { beEager, lookSoon, tellPages, watch, type Crash, type WatchedApp } from "./memory";
import { see, seen } from "./seen";

const MINUTE = 60_000;
/** "Again and again": three times in five minutes, or five times in an hour. */
const SOON = { times: 3, within: 5 * MINUTE };
const OFTEN = { times: 5, within: 60 * MINUTE };
/** An app that should run gets this long to come back by itself. */
const DOWN_MS = 75_000;
/** By then it has usually been started again, and the note can say so. */
const NOTE_AFTER_MS = 10_000;
/** When the computer is switched off, Docker stops all apps as if somebody wanted that, and Switchyard itself within ten seconds. */
const STILL_HERE_MS = 15_000;

interface DockerEvent {
  Action: string;
  Actor: { ID: string; Attributes: Record<string, string> };
  time: number;
  timeNano: number;
}

/** What is known about a container that still runs. */
interface Marks { stoppedAt?: number; asked?: number; sickAt?: number; memoryAt?: number }
const g = globalThis as unknown as { __switchyardMarks?: Map<string, Marks>; __switchyardEnds?: Map<string, "crash" | "stop"> };
const marks = (g.__switchyardMarks ??= new Map());
/** How each part of each app ended the last time, until it starts again. */
const ends = (g.__switchyardEnds ??= new Map());

/** HUP, USR1 and USR2 usually ask a program to read its settings again. If it ends right after that, it was that signal. */
const REQUESTS = new Set(["1", "10", "12"]);

function takeEvent({ Action, Actor: { ID: container, Attributes: labels }, time }: DockerEvent): void {
  const at = time * 1000;
  if (Action === "oom") watch().starved = { at, container, name: labels.name };
  const place = appOf(trueLabels({ Names: [`/${labels.name}`], Labels: labels }));
  if (!place) return;
  if (Action === "pause" || Action === "unpause") return lookSoon();
  const mark = marks.get(container) ?? {};
  marks.set(container, mark);
  if (Action === "kill") {
    if (REQUESTS.has(labels.signal)) mark.asked = at;
    else mark.stoppedAt ??= at;
  } else if (Action === "health_status: unhealthy") mark.sickAt = at;
  else if (Action === "health_status: healthy") mark.sickAt = undefined;
  else if (Action === "oom") {
    // Docker can say it several times for one stop.
    if (!mark.memoryAt) remember(place, { at, container, code: null, memory: true });
    mark.memoryAt = at;
  } else if (Action === "die") ended(place, container, at, Number(labels.exitCode ?? NaN), mark);
  else if (Action === "start") started(place, at);
}

function remember({ app, part }: { app: string; part: string }, crash: Pick<Crash, "at" | "container" | "code"> & Partial<Crash>): void {
  const { crashes } = watch();
  crashes.set(app, [...crashes.get(app) ?? [], { part, memory: false, sick: false, again: false, told: false, ...crash }]);
}

function ended(place: { app: string; part: string }, container: string, at: number, code: number, mark: Marks): void {
  marks.delete(container);
  const { app: name, part } = place;
  const app = appCalled(name);
  // Swarm ends and replaces a container that isn't well. That is not a wish of the owner.
  const sick = mark.sickAt !== undefined && mark.stoppedAt !== undefined && mark.stoppedAt - mark.sickAt < 15_000;
  const wanted = !sick && !mark.memoryAt && (mark.stoppedAt !== undefined || (mark.asked !== undefined && at - mark.asked < 10_000));
  // One part of several may do its work and end.
  const finished = code === 0 && part !== "";
  const key = `${name}/${part}`;
  ends.set(key, wanted ? "stop" : "crash");
  if (wanted && app) {
    app.changedAt = Date.now();
    // Nobody starts a part of a stack again that was stopped by hand.
    if (part) setTimeout(() => { if (ends.get(key) === "stop") see(app.service.id, { off: at }); }, STILL_HERE_MS).unref();
  }
  if (!wanted && !finished) {
    const memory = watch().crashes.get(name)?.find((crash) => crash.container === container && crash.memory);
    if (memory) memory.code = code;
    else remember(place, { at, container, code: Number.isNaN(code) ? null : code, sick });
  }
  if (app) beEager(app);
  lookSoon();
}

function started({ app: name, part }: { app: string; part: string }, at: number): void {
  const app = appCalled(name);
  if (ends.get(`${name}/${part}`) !== "crash") {
    if (app) app.changedAt = Date.now();
  } else for (const crash of watch().crashes.get(name) ?? []) if (crash.part === part && crash.at <= at) crash.again = true;
  ends.delete(`${name}/${part}`);
  if (app) {
    if (seen(app.service.id).off) see(app.service.id, { off: 0 });
    beEager(app);
  }
  lookSoon();
}

/** Listens for as long as Switchyard runs. When the line breaks, Docker repeats what was missed. */
export async function followDocker(): Promise<void> {
  let last = Date.now() * 1e6;
  for (let wait = 1_000; ; wait = Math.min(wait * 2, 30_000)) {
    const known = last;
    try {
      const stream = await docker.getEvents({
        filters: { type: ["container"], event: ["start", "die", "kill", "oom", "health_status", "pause", "unpause"] },
        since: Math.floor(last / 1e9),
      });
      stream.setEncoding("utf8");
      let rest = "";
      // Not with readline: it never notices when the connection is cut off.
      for await (const chunk of stream) {
        const lines = (rest + chunk).split("\n");
        rest = lines.pop()!;
        for (const event of lines.filter(Boolean).map((line) => JSON.parse(line) as DockerEvent)) {
          if (event.timeNano <= known) continue;
          last = Math.max(last, event.timeNano);
          wait = 1_000;
          takeEvent(event);
        }
      }
    } catch (error) {
      // Once, not at every try.
      if (wait === 1_000) console.warn("[watch] the line to Docker broke:", error instanceof Error ? error.message : error);
    }
    await new Promise((resolve) => { setTimeout(resolve, wait).unref(); });
  }
}

const count = (n: number) => (n === 1 ? "once" : n === 2 ? "twice" : `${n} times`);
const partWords = (part: string) => (part ? `Its part “${part}”` : "It");
const whyOf = ({ code, memory, sick }: Crash) => (sick ? "Its own health check failed, so it was stopped" : whyItStopped(code, "", memory));

/** Decides what the crashes so far mean. Called every few seconds. */
export async function judgeCrashes(): Promise<void> {
  const { crashes, apps } = watch();
  const now = Date.now();
  for (const [name, list] of crashes) {
    const recent = list.filter(({ at }) => now - at < OFTEN.within);
    if (recent.length) crashes.set(name, recent);
    else crashes.delete(name);
  }
  // Containers can also vanish without a word.
  for (const [id, mark] of marks) if (Object.values<number | undefined>({ ...mark }).every((at) => !at || now - at > 60 * MINUTE)) marks.delete(id);
  const open = notOver().filter(isBreakdown);
  for (const app of apps.values()) {
    const trouble = open.find(({ targetId, kind }) => targetId === app.service.id && (kind === "crash" || kind === "memory"));
    const list = crashes.get(app.service.appName) ?? [];
    const state = trouble && !app.unknown && howItIs(app, list, trouble);
    if (trouble && state && state !== "over") markMended(trouble.fingerprint, state === "mended");
    if (trouble && state === "over") {
      closeIncident(trouble.fingerprint, `“${app.service.name}” ${trouble.kind === "memory" ? "has enough memory again" : "stays on again"}`);
    } else if (isBeingUpdated(app) || isWarmingUp() || conditionOf(app.service) === "off") continue;
    else if (isLeftAlone(app)) crashes.delete(app.service.appName);
    else if (list.some(({ told }) => !told)) {
      if (isSettled(app) || !isExcused(app, list, list.at(-1)!)) await judgeCrash(app, list, open.find(({ targetId }) => targetId === app.service.id)?.fingerprint);
    } else if (app.downSince && now - app.downSince >= DOWN_MS && !open.some(({ targetId }) => targetId === app.service.id)) await judgeDown(app);
  }
}

/**
 * Right after a change a program may stop a few times until it finds what it
 * needs, such as its database. One that worked before it stopped has no excuse.
 */
function isExcused(app: WatchedApp, list: Crash[], { part, at, memory }: Crash): boolean {
  const change = lastChange(app);
  if (memory || at < change || at >= change + SETTLE_MS) return false;
  const pageWorked = app.fineAt > change && at >= app.fineAt && (!part || part === app.address?.serviceName);
  return !pageWorked && list.find((crash) => crash.part === part && crash.at >= change)!.at - change < WORKED_MS;
}

/** "mended": it runs again and its page opens, and nobody has to fear that it stops in a minute. It is over once it has stayed on for a while. */
function howItIs(app: WatchedApp, list: Crash[], trouble: Trouble): "bad" | "mended" | "over" {
  if (conditionOf(app.service) !== "up" || app.downSince) return "bad";
  const { page } = seen(app.service.id);
  // Without an address its page isn't asked, even if it had one before. And one that never opened at this address is another matter.
  if (app.address && page && (!app.page || app.page.url === page.url) && app.good < 2) return "bad";
  const last = Math.max(list.at(-1)?.at ?? 0, trouble.openedAt);
  const change = lastChange(app);
  // While Switchyard itself was off, it saw nothing.
  const quiet = Date.now() - Math.max(last, change, app.downAt, watch().startedAt);
  const enough = change > last ? SETTLE_MS : trouble.again || list.length >= OFTEN.times ? PROOF_MS : trouble.kind === "memory" ? 10 * MINUTE : 5 * MINUTE;
  return quiet >= enough ? "over" : change > last || (trouble.kind === "crash" && list.length < SOON.times) ? "mended" : "bad";
}

/** `known`: an incident about this app that is open already. It gets the news instead of a second one. */
async function judgeCrash(app: WatchedApp, list: Crash[], known: string | undefined): Promise<void> {
  const { service } = app;
  const now = Date.now();
  const last = list.at(-1)!;
  const ofPart = list.filter(({ part }) => part === last.part);
  const soon = ofPart.filter(({ at }) => now - at < SOON.within);
  // Somebody has put something else in its place by now, often the version before. That one has to show itself what it does.
  const isPast = last.at < lastChange(app);
  // It happened, but in the meantime it runs, for example because its database was slower to start.
  const lasting = !isPast && (!last.again || now - last.at < MINUTE);
  const again = lasting && (soon.length >= SOON.times || ofPart.length >= OFTEN.times);
  const memory = isPast ? undefined : list.find((crash) => crash.memory && !crash.told);
  if (!again && !memory) {
    if (now - last.at >= NOTE_AFTER_MS) note(app, list, last);
    return;
  }
  if (again && !known) {
    // Perhaps somebody has just put another version in its place. That one has to show itself what it does.
    await lookOnceMore();
    if (watch().apps.get(service.id) !== app || last.at < lastChange(app) || isBeingUpdated(app) || conditionOf(app.service) === "off") return;
  }
  const moments = await lastMoments(last.container, { since: last.at });
  const [times, span] = soon.length >= SOON.times ? [soon.length, "5 minutes"] : [ofPart.length, "an hour"];
  const facts = ofPart.slice(-6).map((crash) => {
    const why = whyOf(crash);
    return `On ${moment(crash.at)} ${partWords(crash.part).toLowerCase()} stopped. ${why}${crash.code === null || why.includes(`code ${crash.code}`) ? "" : ` (exit code ${crash.code})`}.`;
  });
  if (moments.memoryLimit) facts.push(`It may use ${memorySize(moments.memoryLimit)} of memory.`);
  const common = { target: targetOf(service), evidence: evidence({ facts, name: last.part || service.name, moments, page: app.page }) };
  for (const crash of list) crash.told = true;
  if (again) {
    await openIncident({
      ...common, kind: "crash", fingerprint: known ?? `crash:${service.id}`, title: `“${service.name}” keeps stopping`,
      detail: `${partWords(last.part)} stopped by itself ${count(times)} in ${span}. ${whyOf(last)}.${moments.reason && !last.memory ? ` Probably: ${moments.reason}.` : ""}`,
    });
  } else {
    await openIncident({
      ...common, kind: "memory", fingerprint: known ?? `memory:${service.id}`, title: `“${service.name}” ran out of memory`,
      detail: moments.memoryLimit
        ? `${partWords(memory!.part)} needed more than the ${memorySize(moments.memoryLimit)} it may use, so the system stopped it.`
        : `This computer had no memory left, so the system stopped ${memory!.part ? `its part “${memory!.part}”` : "it"}.`,
    });
  }
}

/** Once is no drama. It is written down, and that's it. */
function note(app: WatchedApp, list: Crash[], last: Crash): void {
  const times = list.filter(({ told }) => !told).length;
  for (const crash of list) crash.told = true;
  // It runs now. What it needed to get there doesn't count any more.
  watch().crashes.set(app.service.appName, list.filter((crash) => !isExcused(app, list, crash)));
  if (Date.now() - app.notedAt < SOON.within) return;
  app.notedAt = Date.now();
  recordActivity({
    actor: SYSTEM, action: "watch.crash", target: targetOf(app.service), result: "failed", title: `“${app.service.name}” stopped ${last.sick ? "working" : "by itself"}`,
    detail: `${last.part ? `It was its part “${last.part}”. ` : ""}${whyOf(last)}. ${times > 1 ? `This happened ${count(times)}. ` : ""}${last.again ? "It runs again." : "It hasn't come back yet."}`,
  });
  tellPages();
}

/** One that never ran, or that somebody stopped by hand, is nobody's news. */
function isDown(app: WatchedApp): boolean {
  return app.downSince > 0 && !app.unknown && isSettled(app) && (!!seen(app.service.id).ran || app.service.status === "done") && !isPartlyOff(app);
}

/** It should run, but nobody saw it stop: its image is gone, or its port is taken, or it isn't well. Or one of its parts stays away. */
async function judgeDown(app: WatchedApp): Promise<void> {
  if (!isDown(app)) return;
  await lookOnceMore();
  if (!isDown(app)) return;
  const { service, sick } = app;
  const missing = sick ? [] : app.missing;
  const [part] = missing;
  const run = await runOf(service, part);
  const moments = await (sick ? lastMoments(sick, { since: app.downSince }) : lastMoments(run?.container, { since: run?.lastStop ?? app.downSince }));
  const about = missing.length > 1 ? `“${part}”: ` : "";
  const why = sick ? "It runs, but its own health check says that it doesn't work"
    : `${part ? `Its part${about ? "s" : ""} ${named(missing)} ${about ? "aren't" : "isn't"} running` : "It should run, but it doesn't"}.${run?.reason ? ` ${about}${run.reason}` : ""}`;
  await openIncident({
    kind: "crash", fingerprint: `crash:${service.id}`, target: targetOf(service), title: `“${service.name}” ${sick ? "isn't well" : part ? "runs only partly" : "isn't running"}`,
    detail: `${why.replace(/\.$/, "")}.${moments.reason ? ` Probably: ${moments.reason}.` : ""}`,
    evidence: evidence({ facts: [`${why.replace(/\.$/, "")}. This has been so since ${moment(app.downSince)}.`], name: part || service.name, moments, page: app.page }),
  });
}
