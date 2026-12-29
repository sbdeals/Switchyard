/**
 * Making, testing and putting back copies: one thing at a time, as jobs that
 * the pages can see. The work is done by the backup program (helper.ts), which
 * goes on when Switchyard is started again; `pickUp` then hears what came of it.
 */
import "server-only";
import { recordActivity, type NewActivity } from "../core/activity";
import { actAs, currentActor, SYSTEM } from "../core/actor";
import { currentGroup } from "../core/grouping";
import { jobEnd, runningJob, startJob, type JobHandle } from "../core/jobs";
import { publish } from "../core/live";
import { Refusal, SEE_LOG } from "../core/route";
import { getSettings } from "../core/settings";
import type { Job } from "../core/types";
import { withSystemSession, type Service } from "../dokploy";
import { deployAndCheck, seeWhetherItWorks } from "../gateway/deploy";
import { forgetWorkspace, systemWorkspace, targetOf } from "../gateway/workspace";
import { keepFolders, namelessFolders } from "../storage";
import { readProjects, updating } from "../walls/projects";
import { closeIncident, openIncident } from "../watch/incidents";
import { alone, isBusy, refuseIfBusy } from "./alone";
import { addFailure, getCopy, isGood, lastFailure, listCopies, missingIn, missingOf, nameIn, newestCopy, ownersOf, viewOf, withSharing, writeDown } from "./copies";
import { followHelper, helperFromBefore, runHelper, type Before, type Ended } from "./helper";
import { holding } from "./hold";
import { placeOf } from "./place";
import { planRestore, type Planned } from "./plan";
import type { Heard, Problem } from "./told";
import type { Copy, CopyReason, CopyTest, Unfinished } from "./types";
import { lookOutside, unkeptOf, unkeptWords } from "./unkept";
import { STORAGE_KEEPER, wakeFrozen } from "./wake";
import { atStart, busyWith, list, moment, NO_DOCKER, NOTES, SETTINGS, shareMade, size, whyNoCopy, whyNotBack } from "./words";

type Names = (app: string) => string;
type Shared = Pick<Heard, "folder" | "unfinished">;
const g = globalThis as unknown as { __switchyardCopies?: Shared };
const shared = (g.__switchyardCopies ??= { folder: null, unfinished: null });

/** Room and disk of the folder, as they were when somebody last looked. */
export const folderSeen = (): Heard["folder"] => shared.folder;
export { isBusy };

function begin(what: Pick<Job, "kind" | "subject" | "title">, busy: string, work: (job: JobHandle) => Promise<string>): Job {
  if (!runningJob(what.kind, what.subject)) refuseIfBusy();
  return startJob(what, (job) => alone(busy, () => work(job)));
}

/** Why, as the end of a sentence. */
function reasonOf(error: unknown): string {
  if (!(error instanceof Refusal)) console.warn("[backup]", error instanceof Error ? error.message : error);
  return (error instanceof Refusal ? error.message : SEE_LOG).replace(/\.$/, "");
}

const tellPages = () => publish({ type: "settings", area: "backup" });

/** What the program found in the folder is what counts. */
function takeIn(heard: Heard): void {
  writeDown(heard);
  if (heard.folder) shared.folder = heard.folder;
  // It says so at the end if there is something, so whoever got that far and said nothing knows that there isn't.
  if (heard.folder || heard.unfinished) shared.unfinished = heard.unfinished;
  const rest = unfinishedNow();
  if (!rest) closeIncident("restore", "Everything is back");
  else {
    const detail = `${rest.why}${rest.missing.length ? ` Still missing: ${list(rest.missing)}.` : ""} Go on with it in Settings, under Backups.`;
    void openIncident({ kind: "backup", fingerprint: "restore", title: "Putting everything back isn't finished", detail }).catch(reasonOf);
  }
  tellPages();
}

/** What is back and what isn't, if putting everything back was cut off. */
export function unfinishedNow(): Unfinished | null {
  const { unfinished } = shared;
  if (!unfinished) return null;
  const { done, failed } = unfinished;
  const copy = getCopy(unfinished.copy);
  const { apps, parts } = copy ?? { apps: [], parts: [] };
  const nameOf = nameIn({ apps }, null);
  // Some parts have their turn only when all apps are there, and some couldn't be put back.
  const waiting = parts.filter(({ name }) => done.includes(`not:${name}`)).flatMap(({ owner }) => ownersOf(owner));
  const steps = [
    ...apps.map(({ app }) => ({ name: nameOf(app), there: done.includes(`app:${app}`) && !waiting.includes(app) })),
    ...(parts.some(({ kind }) => kind === "notes") ? [{ name: NOTES, there: done.includes("notes") }] : []),
  ];
  return {
    copy: unfinished.copy, at: copy?.startedAt ?? null, before: getCopy(unfinished.before)?.startedAt ?? null,
    why: whyNotBack({ heard: { failed, unfinished, changed: true, settings: [] }, code: 137 }, copy ? partNames(copy, nameOf) : nameOf),
    back: steps.filter(({ there }) => there).map(({ name }) => name), missing: steps.filter(({ there }) => !there).map(({ name }) => name),
  };
}

function note(entry: Omit<NewActivity, "actor">): void {
  const group = currentGroup();
  // An assistant's call is written down as a whole.
  if (group) group.lines.push(entry.title);
  else recordActivity({ actor: currentActor() ?? SYSTEM, ...entry });
}

async function namesToday(copy?: Copy): Promise<Names> {
  const { services } = await systemWorkspace({ maxAgeMs: 60_000 }).catch(() => ({ services: null }));
  return nameIn(copy ?? listCopies()[0] ?? { apps: [] }, services);
}
/** A part of a copy, by whose it is. */
const partNames = (copy: Copy, nameOf: Names): Names => (part) => {
  const owner = copy.parts.find(({ name }) => name === part)?.owner;
  return owner ? [...new Set(ownersOf(owner).map(nameOf))].join(", ") : nameOf(part);
};

export function testWords(test: Omit<CopyTest, "at"> | null, nameOf: Names): string {
  if (!test) return "not tested";
  if (test.state === "skipped") return "not tested, there was no room for it";
  if (test.state === "failed") return test.what ? `the test failed: “${nameOf(test.what)}” couldn't be opened` : "the test failed: it is damaged";
  const many = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;
  return `tested: ${[...(test.servers ? [`${many(test.servers, "database")} with ${many(test.tables, "table")}`] : []), ...(test.files ? [many(test.files, "database file")] : [])].join(" and ") || "all files"} put back and opened`;
}

// ---- making and testing -------------------------------------------------------------------------------------------

/** Says that something is wrong with the copies, or that it is over. */
export async function judge(): Promise<void> {
  if (!getSettings("backup").on) return closeIncident("backup", "The nightly copies are switched off");
  const failure = lastFailure();
  const newest = newestCopy();
  const complete = listCopies().find((copy) => !copy.only.length && copy.startedAt <= Date.now() && isGood(copy));
  const kept = complete ? `The last complete copy is from ${moment(complete.startedAt)}, and it is kept.` : "There is no complete copy that was tested.";
  const say = (title: string, detail: string, evidence: string) => openIncident({ kind: "backup", fingerprint: "backup", title, detail: `${detail} ${kept}`, evidence }).then(() => {});
  if (failure) return say("The last copy didn't work", failure.why, `Making a copy of everything failed: ${failure.why}`);
  if (!newest) return;
  const { missing } = viewOf(newest, null);
  if (missing.length) {
    const rest = missing.includes(SETTINGS) ? "Without them, only single apps can be put back from it, not everything." : "Everything else is in it.";
    return say("The last copy isn't complete", `${atStart(list(missing))} couldn't be copied. ${rest}`, newest.parts.filter(({ kind }) => kind === "missing").map(({ name, info }) => `${name}: ${info}`).join("\n"));
  }
  if (newest.test?.state === "failed") {
    return say("The last copy can't be put back", `Switchyard tried it out, and ${testWords(newest.test, partNames(newest, nameIn(newest, null)))}.`, `${newest.test.what}: ${newest.test.why}`);
  }
  closeIncident("backup", "The copies work again");
}

export function makeCopy(reason: "night" | "owner"): Job {
  return begin({ kind: "backup", subject: "everything", title: "Making a copy of everything" }, "A copy is being made right now.", async (job) => {
    const startedAt = Date.now();
    const nameOf = await namesToday();
    let ended: Ended | string;
    try {
      ended = await runHelper(["make"], { env: { REASON: reason }, signal: job.signal, told: (heard) => job.progress(shareMade(heard), busyWith(heard, nameOf)) });
    } catch (error) {
      console.warn("[backup] could not start:", error instanceof Error ? error.message : error);
      ended = error instanceof Refusal ? error.message : NO_DOCKER;
    }
    return made(ended, startedAt, reason, job.signal.aborted);
  });
}

async function made(ended: Ended | string, startedAt: number, reason: CopyReason, stopped: boolean): Promise<string> {
  if (typeof ended !== "string") takeIn(ended.heard);
  const id = typeof ended === "string" ? undefined : ended.heard.made?.copy;
  const copy = id ? getCopy(id) : null;
  if (!copy) {
    const why = typeof ended === "string" ? ended : whyNoCopy(ended, (await placeOf(getSettings("backup").folder)).shown);
    addFailure({ startedAt, reason, why, stopped });
    tellPages();
    if (!stopped) await judge();
    note({ action: "backup.make", title: stopped ? "Stopped making a copy" : "Couldn't make a copy", result: "failed", error: why, ms: Date.now() - startedAt });
    throw new Refusal(why);
  }
  await judge();
  const nameOf = partNames(copy, nameIn(copy, null));
  const { missing } = viewOf(copy, null);
  // If Dokploy doesn't answer, what was known about it still helps.
  await lookOutside().catch((error) => console.warn("[backup]", error instanceof Error ? error.message : error));
  const outside = unkeptWords(await systemWorkspace({ maxAgeMs: 60_000 }).then(({ services }) => unkeptOf(services), () => []));
  const problem = missing.length ? `${list(missing)} couldn't be copied` : copy.test?.state === "failed" ? testWords(copy.test, nameOf) : null;
  const line = `${size(copy.bytes)}, ${testWords(copy.test, nameOf)}${outside && `. ${outside}`}`;
  note({ action: "backup.make", title: "Made a copy of everything", detail: line, result: problem ? "failed" : "done", error: problem, ms: Date.now() - startedAt });
  if (problem) throw new Refusal(`A copy was made, but ${problem}.${outside && ` ${outside}.`}`);
  return line;
}

export function testCopy(id: string): Job {
  const copy = getCopy(id);
  if (!copy) throw new Refusal("This copy isn't there anymore.", 404);
  const when = moment(copy.startedAt);
  return begin({ kind: "backup", subject: id, title: `Testing the copy of ${when}` }, "A copy is being tested right now.", async (job) => {
    const nameOf = partNames(copy, await namesToday(copy));
    const steps = copy.parts.filter(({ kind }) => ["database", "volume", "dokploy", "notes"].includes(kind)).length + 1;
    const ended = await runHelper(["test", id], { signal: job.signal, told: (heard) => job.progress(Math.max(0, heard.tests - 1) / steps, busyWith(heard, nameOf)) });
    takeIn(ended.heard);
    const { tested } = ended.heard;
    if (!tested) throw new Refusal(whyNotBack(ended, nameOf));
    await judge();
    const line = testWords(tested, nameOf);
    note({ action: "backup.test", title: `Tested the copy of ${when}`, detail: line, result: tested.state === "ok" ? "done" : "failed", error: tested.state === "ok" ? null : line });
    if (tested.state !== "ok") throw new Refusal(`This copy: ${line}.`);
    return line;
  });
}

// ---- putting back -------------------------------------------------------------------------------------------------

const RESTORING = "Something is being put back right now.";

/** `apps`: as Dokploy calls them. None: everything. The plan is what the owner agreed to, `without`: what they were told can't be copied of how it is now. */
export async function putBack(id: string, apps: readonly string[], without: string[] = []): Promise<Job> {
  refuseIfBusy();
  const plan = await planRestore(id, apps);
  await refuseWhileUpdating(plan);
  return begin(
    { kind: "restore", subject: plan.apps.join(" ") || "everything", title: plan.apps.length ? `Putting back ${list(plan.names)}` : "Putting everything back" }, RESTORING,
    (job) => withSystemSession(() => (plan.apps.length ? someApps : everything)(job, { ...plan, without })),
  );
}

/** A new version that is being built right now would start in the middle of it. */
async function refuseWhileUpdating({ copy, apps }: Pick<Planned, "copy" | "apps">): Promise<void> {
  if (runningJob("walls")) throw new Refusal("A wall is changing right now, which takes a minute. Try again after that.", 409);
  const wanted = withSharing(copy, apps);
  const [busy] = await withSystemSession(async () => {
    const all = (await readProjects()).flatMap((project) => project.apps);
    return updating(apps.length ? all.filter(({ appName }) => wanted.includes(appName)) : all);
    // A Dokploy that doesn't answer builds nothing either, and a copy may be what makes it well again.
  }).catch(() => []);
  if (busy) throw new Refusal(`“${busy.name}” is being put online right now. Try again when that is done.`, 409);
}

/** Does what is missing since putting everything back was cut off. What is back already is in use again and stays as it is, so nothing has to be copied first. */
export async function goOn(id: string): Promise<Job> {
  refuseIfBusy();
  if (shared.unfinished?.copy !== id) throw new Refusal("There is nothing left to go on with.", 409);
  const copy = getCopy(id);
  if (!copy) throw new Refusal("This copy isn't there anymore.", 404);
  await refuseWhileUpdating({ copy, apps: [] });
  return begin({ kind: "restore", subject: "everything", title: "Putting back what is missing" }, RESTORING, (job) => withSystemSession(async () => {
    const startedAt = Date.now();
    return allBack(job, await holding([], async () => putAll(job, copy, { GO_ON: "1" }, 0)), startedAt);
  }));
}

/** How it is now, so that the owner can change their mind. Without that nothing is changed, unless they said yes to it. */
async function keepPresent(job: JobHandle, { copy, apps, without }: Planned, nameOf: Names): Promise<string | undefined> {
  const ended = await runHelper(["make"], {
    env: { REASON: "before", ...(apps.length ? { ONLY: apps.join(" "), FROM: copy.id } : {}) }, signal: job.signal,
    told: (heard) => job.progress(shareMade(heard) / 2, `First, how it is now. ${busyWith(heard, nameOf)}`),
  });
  takeIn(ended.heard);
  job.signal.throwIfAborted();
  const { made, failed, problems } = ended.heard;
  // It was deleted with all it had.
  if (failed?.what === "nothing" && apps.length) return undefined;
  const first = "Nothing was changed, because how it is now has to be copied first, and";
  if (!made) throw new Refusal(`${first} that didn't work. ${whyNoCopy(ended, (await placeOf(getSettings("backup").folder)).shown)}`);
  const unsaid = made.missing ? missingOf(problems).filter((one) => !without.includes(one)) : [];
  if (unsaid.length) throw new Refusal(`${first} ${list(missingIn(unsaid, nameOf))} couldn't be copied. If you want to go on without that, put it back once more: this time you are asked about it.`);
  return made.copy;
}

async function someApps(job: JobHandle, plan: Planned): Promise<string> {
  const startedAt = Date.now();
  const { copy, apps } = plan;
  const nameOf = await namesToday(copy);
  const { ended, safetyCopy } = await holding(withSharing(copy, apps), async () => {
    const safetyCopy = await keepPresent(job, plan, nameOf);
    return { ended: await putInto(job, copy, apps, nameOf), safetyCopy };
  });
  const result = await someBack(job, ended, copy.id, apps, startedAt);
  return safetyCopy ? `${result}. Safety copy ID: ${safetyCopy}` : result;
}

/**
 * Apps alone of which the copy has something that was only in their container: nobody had given them storage for it.
 * Docker throws such a container away with all that is in it, and starts a new one. Of a database the copy doesn't say where it was.
 */
const unnamedIn = ({ parts, apps }: Copy, wanted: readonly string[]) => wanted.filter((app) => apps.some((one) => one.app === app && one.kind === "application")
  && parts.some(({ kind, owner, name }) => ownersOf(owner).includes(app) && (kind === "database" || (kind === "volume" && /^[0-9a-f]{64}$/.test(name)))));

/** Those of them that still have no storage for it. One that is off has nothing at all. */
async function homelessIn(copy: Copy, apps: readonly string[], services: readonly Service[]): Promise<string[]> {
  const unnamed = services.filter(({ appName }) => unnamedIn(copy, apps).includes(appName));
  const folders = await Promise.all(unnamed.map(namelessFolders));
  return unnamed.filter((_, i) => folders[i]?.length !== 0).map(({ appName }) => appName);
}

/** Before something goes back into such an app, it starts with storage that stays. */
async function putInto(job: JobHandle, copy: Copy, apps: readonly string[], nameOf: Names): Promise<Ended> {
  const unnamed = unnamedIn(copy, apps);
  for (const service of unnamed.length ? (await systemWorkspace({ maxAgeMs: 0 })).services : []) {
    const folders = unnamed.includes(service.appName) ? await namelessFolders(service) ?? [] : [];
    if (folders.length) await keepFolders({ ...service, type: "application" }, folders, { empty: true });
  }
  const parts = copy.parts.filter(({ kind, owner }) => (kind === "database" || kind === "volume") && ownersOf(owner).some((app) => apps.includes(app))).length;
  return runHelper(["one", copy.id, ...apps], {
    signal: job.signal, told: (heard) => job.progress(0.5 + 0.4 * Math.min(1, (heard.done + heard.tests) / (parts + 3)), busyWith(heard, partNames(copy, nameOf))),
  });
}

/**
 * The program did its part. What was deleted has to be put online again, and it all has to work.
 * `again`: since when it was done once more, for apps that had no place for it until they were online.
 */
async function someBack(job: JobHandle, ended: Ended, id: string, apps: readonly string[], startedAt: number, again?: number): Promise<string> {
  takeIn(ended.heard);
  forgetWorkspace();
  const today = await systemWorkspace({ maxAgeMs: 0 }).then(({ services }) => services, () => null);
  const all = today ?? [];
  const services = all.filter(({ appName }) => apps.includes(appName));
  const copy = getCopy(id);
  const nameOf = nameIn(copy ?? { apps: [] }, all);
  const names = apps.map(nameOf);
  const title = `Put ${list(names)} back${copy ? ` as ${names.length > 1 ? "they were" : "it was"} on ${moment(copy.startedAt)}` : ""}`;
  const write = (error: string | null, detail = "") => note({
    action: "backup.restore", title, detail, target: services.length === 1 ? targetOf(services[0]) : null, result: error ? "failed" : "done", error, ms: Date.now() - startedAt,
  });
  if (!ended.heard.back) {
    const why = whyNotBack(ended, copy ? partNames(copy, nameOf) : nameOf);
    write(why);
    throw new Refusal(why);
  }
  if (!today) {
    const why = `What was saved in ${list(names)} is back, but Dokploy, the program that runs your apps, doesn't answer. So nobody knows whether ${names.length > 1 ? "they work" : "it works"}. Look in a few minutes. If something is missing, put it back once more.`;
    write(why);
    throw new Refusal(why);
  }
  job.progress(0.9, "Checking that it works");
  const words: string[] = [];
  let broken = "";
  const homeless = copy ? await homelessIn(copy, apps, services) : [];
  const next: string[] = [];
  // Databases first: the others need them.
  for (const service of services.sort((a, b) => Number(b.kind === "database") - Number(a.kind === "database"))) {
    const { appName, kind } = service;
    const said = (text: string) => job.progress(0.9, `${service.name}: ${text}`);
    const nowhere = homeless.includes(appName);
    if (ended.heard.gone.includes(appName) || (nowhere && !again)) {
      let rest: Promise<{ ok: boolean; summary: string }> | undefined;
      const context = { actor: currentActor() ?? SYSTEM, signal: job.signal, note: said, fields: {}, later: (outcome: typeof rest) => { rest = outcome; } };
      const first = await deployAndCheck(service, context, { title: `Put ${service.name} online again` });
      const { ok, summary } = (await rest) ?? first;
      words.push(summary);
      if (!ok) broken ||= summary;
      if (!again && (nowhere || (kind === "compose" && (await namelessFolders(service))?.length))) next.push(appName);
    } else {
      const works = await seeWhetherItWorks(service, { note: said, signal: job.signal }, { since: again ?? startedAt, waitMs: 75_000 });
      words.push(`${service.name}: ${works.short}`);
      const lost = nowhere ? "it has no storage that stays. Add that on its page, under Volumes & mounts, and put it back once more"
        : ended.heard.problems.some(({ kind, name }) => kind === "place" && copy?.parts.some((part) => part.name === name && ownersOf(part.owner).includes(appName))) ? "some of that has no place in it anymore" : "";
      if (lost) broken ||= `“${service.name}” is there again, but not all that was saved in it: ${lost}`;
      else if (!works.ok) broken ||= `“${service.name}” has its data back, but it doesn't work: ${works.short}`;
    }
  }
  // Now they have a place for it.
  if (copy && next.length) {
    const since = Date.now();
    const more = await holding(withSharing(copy, next), () => putInto(job, copy, next, nameOf)).catch((error: unknown) => {
      broken = `${list(next.map(nameOf))} ${next.length > 1 ? "are" : "is"} online again, but without what was saved there. ${reasonOf(error)}`;
    });
    if (more) {
      more.heard.settings.push(...ended.heard.settings);
      return someBack(job, more, id, apps, startedAt, since);
    }
  }
  // A copy of only this app has what was saved in it, not the app. The assistant and what somebody started by hand never were in Dokploy.
  const lost = apps.filter((app) => (copy?.apps.some((one) => one.app === app) || ended.heard.gone.includes(app)) && !services.some(({ appName }) => appName === app)).map(nameOf);
  if (lost.length) words.push(`What was saved in ${list(lost)} is back, but the ${lost.length > 1 ? "apps themselves aren't" : "app itself isn't"} there`);
  write(broken || null, words.join("\n"));
  if (broken) throw new Refusal(`${broken}.`);
  const back = names.filter((name) => !lost.includes(name));
  return [...(back.length ? [`${list(back)} ${back.length > 1 ? "are" : "is"} back`] : []), ...(lost.length ? words.slice(-1) : [])].join(". ");
}

async function everything(job: JobHandle, plan: Planned): Promise<string> {
  const startedAt = Date.now();
  const nameOf = partNames(plan.copy, await namesToday(plan.copy));
  const ended = await holding([], async () => {
    const before = await keepPresent(job, plan, nameOf);
    return putAll(job, plan.copy, before ? { BEFORE: before } : {}, 0.5);
  });
  return allBack(job, ended, startedAt);
}

/** It can't be stopped any more: in the middle of it nothing would work. Switchyard itself is made anew at the end. `from`: how much of the job was done before. */
async function putAll(job: JobHandle, copy: Copy, env: Record<string, string>, from: number): Promise<Ended> {
  const nameOf = partNames(copy, nameIn(copy, null));
  const steps = copy.parts.length + copy.apps.length + 6;
  return runHelper(["all", copy.id], {
    env: { ADDR: process.env.SWITCHYARD_HOST_IP ?? "", ...env }, told: (heard) => job.progress(from + (1 - from) * Math.min(1, heard.done / steps), busyWith(heard, nameOf)),
  });
}

async function allBack(job: JobHandle, ended: Ended, startedAt: number): Promise<string> {
  takeIn(ended.heard);
  forgetWorkspace();
  const { back, from, problems, newer } = ended.heard;
  const copy = from && getCopy(from.copy);
  const nameOf = copy ? partNames(copy, nameIn(copy, null)) : (app: string) => app;
  const title = `Put everything back${copy ? ` as it was on ${moment(copy.startedAt)}` : ""}`;
  if (!back) {
    const why = whyNotBack(ended, nameOf);
    note({ action: "backup.restore", title, result: "failed", error: why, ms: Date.now() - startedAt });
    throw new Refusal(why);
  }
  const words: Record<string, string> = {
    storage: "* is online, but without what was saved in it", app: "* didn't start", place: "* is there without a part of what it had saved: that has no place in it anymore",
    part: "What * had saved couldn't be put back yet",
    network: "A private network is missing", router: "The addresses may not work yet", key: "The apps have to be started by hand, in Dokploy",
    switchyard: "Switchyard's own notes couldn't be put back", secret: "Dokploy can't read its saved passwords",
  };
  const troubles = (copy ? await nowIntoStorage(job, copy, nameOf, problems) : problems)
    .map(({ kind, owner, name, why }) => `${(words[kind] ?? kind).replaceAll("*", () => `“${nameOf(owner || name)}”`)}${why ? `: ${why}` : ""}`);
  note({
    action: "backup.restore", title, detail: [...troubles, ...(newer.length ? [`Newer than the copy, so deleted: ${list(newer)}`] : [])].join("\n"),
    result: troubles.length ? "failed" : "done", error: troubles[0] ?? null, ms: Date.now() - startedAt,
  });
  if (troubles.length) throw new Refusal(`Not everything is back as it was: ${troubles.join(". ")}.`);
  return "Everything is back";
}

/** Switchyard's own notes were put back while they were damaged (notes.ts). They themselves are from before that. */
function notesBack(ended: Ended, startedAt: number): string {
  takeIn(ended.heard);
  const { back, from, problems } = ended.heard;
  const copy = from && getCopy(from.copy);
  const error = back ? null : whyNotBack(ended, (name) => name);
  note({
    action: "backup.restore", title: `Put Switchyard's own notes back${copy ? ` as they were on ${moment(copy.startedAt)}` : ""}`,
    detail: problems.map(({ why }) => why).join("\n"), result: error ? "failed" : "done", error, ms: Date.now() - startedAt,
  });
  if (error) throw new Refusal(error);
  return "Switchyard's own notes are back";
}

/** Apps alone have started with an empty place again for what nobody had given them storage for. The answer is what is still wrong then. */
async function nowIntoStorage(job: JobHandle, copy: Copy, nameOf: Names, problems: Problem[]): Promise<Problem[]> {
  const apps = copy.apps.map(({ app }) => app);
  let homeless = unnamedIn(copy, apps);
  const others = () => problems.filter(({ kind, name }) => kind !== "place" || !copy.parts.some((part) => part.name === name && ownersOf(part.owner).some((app) => homeless.includes(app))));
  if (!homeless.length) return problems;
  try {
    homeless = await homelessIn(copy, apps, (await systemWorkspace({ maxAgeMs: 0 })).services);
    if (!homeless.length) return problems;
    const more = await holding(homeless, () => putInto(job, copy, homeless, nameOf));
    takeIn(more.heard);
    if (more.heard.back) return [...others(), ...more.heard.problems];
    throw new Refusal(whyNotBack(more, nameOf));
  } catch (error) {
    return [...others(), ...homeless.map((owner) => ({ kind: "storage", owner, name: "", why: reasonOf(error) }))];
  }
}

// ---- looking ------------------------------------------------------------------------------------------------------

export const lookAgain = (): Promise<void> => alone("Switchyard is looking at the copies.", async () => takeIn((await runHelper(["list"])).heard));

/** Whether copies can go there. Only then it is remembered. */
export const tryFolder = (folder: string): Promise<void> => alone("Switchyard is trying the other folder.", async () => {
  if (unfinishedNow()?.at) throw new Refusal("Putting everything back isn't finished, and what it needs is in the folder of now. Go on with that first.", 409);
  const ended = await runHelper(["choose"], { folder });
  if (ended.code !== 0) throw new Refusal(whyNoCopy(ended, (await placeOf(folder)).shown));
  takeIn(ended.heard);
});

/**
 * At the start of Switchyard: whoever is still frozen goes on, and what the
 * program did without Switchyard is heard and written down.
 */
export async function pickUp(): Promise<void> {
  if (await wakeFrozen(STORAGE_KEEPER) === "woken") note({ action: "backup.make", title: "Woke an app that was frozen while it got storage", result: "done" });
  const before = await helperFromBefore();
  if (!before) {
    if (await wakeFrozen() === "woken") note({ action: "backup.make", title: "Woke the apps that were frozen for a copy", result: "done" });
  } else {
    const restoring = ["one", "all", "notes"].includes(before.command) || before.reason === "before";
    const { id } = startJob(
      { subject: "everything", ...(restoring ? { kind: "restore", title: "Putting something back" } : { kind: "backup", title: before.command === "make" ? "Making a copy of everything" : "Looking at the copies" }) },
      (job) => alone(restoring ? RESTORING : "Switchyard is busy with the copies right now.", () => withSystemSession(() => actAs(SYSTEM, () => hearOut(job, before)))),
    );
    await jobEnd(id);
  }
  // It ends with a look at the folder, unless something went wrong.
  if (!shared.folder) await lookAgain();
}

async function hearOut(job: JobHandle, { command, copy: id, apps = [], reason, startedAt }: Before): Promise<string> {
  const nameOf = await namesToday();
  const listen = () => followHelper({
    signal: command === "make" ? job.signal : undefined, told: (heard) => job.progress(command === "make" ? shareMade(heard) : null, busyWith(heard, nameOf)),
  });
  const ended = await (command === "one" ? holding(withSharing(getCopy(id ?? "") ?? { parts: [] }, apps), listen) : command === "all" ? holding([], listen) : listen());
  const { from } = ended.heard;
  if (command === "all") return allBack(job, ended, startedAt);
  if (command === "notes") return notesBack(ended, startedAt);
  if (reason && reason !== "before") return made(ended, startedAt, reason, job.signal.aborted);
  if (command === "one" && from) return someBack(job, ended, from.copy, from.apps, startedAt);
  takeIn(ended.heard);
  if (reason) {
    const why = "Switchyard was started again before anything was put back, so nothing was changed.";
    note({ action: "backup.restore", title: "Didn't put anything back", result: "failed", error: why });
    throw new Refusal(why);
  }
  return "";
}
