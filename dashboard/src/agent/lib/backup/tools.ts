/** What an assistant can do with the copies: look at them, make one, put an app back. */
import "server-only";
import { said } from "../assistant/when";
import { recordActivity } from "../core/activity";
import { jobEnd } from "../core/jobs";
import { subscribe } from "../core/live";
import { Refusal } from "../core/route";
import { getSettings } from "../core/settings";
import type { Actor, Job, Target } from "../core/types";
import { tool } from "../gateway/registry";
import type { Tool, ToolContext, ToolResult } from "../gateway/types";
import { allowedProjects, findApp, plainName, visible } from "../gateway/workspace";
import { hasSettings, isGood, keepsBeside, listCopies, nameIn, ownersOf, viewOf } from "./copies";
import { placeOf } from "./place";
import { planRestore } from "./plan";
import type { Copy } from "./types";
import { lostFor, unkeptOf, unkeptWords } from "./unkept";
import { besideWords, moment, size, zoneOfOwner } from "./words";
import { folderSeen, makeCopy, putBack, testWords } from "./work";

/** How long an answer may take. A big copy takes longer; then the conversation hears about it later. */
const PATIENCE_MS = 4 * 60_000;
const SHOWN = 10;

/** Follows a job for as long as an answer may take. */
async function seen(job: Job, context: ToolContext, title: string, target?: Target): Promise<ToolResult> {
  const off = subscribe((event) => { if (event.type === "job" && event.job.id === job.id) context.note(`${event.job.note}${event.job.progress === null ? "" : `, ${Math.round(event.job.progress * 100)}%`}`); });
  const work = jobEnd(job.id).finally(off).then((end): ToolResult => (end?.state === "done"
    ? { ok: true, target, summary: `${title}: ${end.note}`, text: `DONE. ${title}: ${end.note}.` }
    : { ok: false, target, summary: end?.error ?? `Stopped: ${title}`, text: `NOT DONE. ${end?.error ?? "The owner stopped it."}` }));
  const inTime = await Promise.race([work, new Promise<null>((resolve) => { setTimeout(resolve, PATIENCE_MS, null).unref(); })]);
  if (inTime) return inTime;
  context.later(work.then((result) => {
    recordActivity({ actor: context.actor, action: "backup.later", title: result.ok ? result.summary : title, target: target ?? null, result: result.ok ? "done" : "failed", error: result.ok ? null : result.summary });
    return result;
  }));
  return {
    ok: true, target, summary: `${title}: still at it`,
    text: "STILL WORKING. This takes longer than an answer may. Tell the owner that you will say when it is done, and stop here. Switchyard tells you as soon as it is.",
  };
}

/** Whether this assistant may know of an app in a copy. One that works for some projects only doesn't hear of the others. */
async function sight(actor: Actor): Promise<{ services: Awaited<ReturnType<typeof visible>>["services"]; may: (app: string) => boolean }> {
  const { services } = await visible(actor);
  return { services, may: (app) => allowedProjects(actor) === "all" || services.some(({ appName }) => appName === app) };
}

const listBackups = tool<Record<string, never>>({
  name: "list_backups", title: "Look at your copies", risk: "look",
  description: "Which copies of the apps' saved data there are, whether they were tested, what is in them, and where they are kept.",
  input: { type: "object", properties: {} },
  doing: () => "Looking at your copies",
  async run(_input, { actor }) {
    const { services, may } = await sight(actor);
    const { on, hour, keep, folder } = getSettings("backup");
    const [copies, { shown }, seenFolder] = [listCopies(), await placeOf(folder), folderSeen()];
    const rule = on ? `Every night at ${said(`${hour}:00`)} (${zoneOfOwner()}) a copy of everything is made, and the last ${keep} are kept.` : "The nightly copies are SWITCHED OFF. The owner can switch them on in Settings under Backups.";
    const disk = seenFolder?.disk === "same" ? " That is the same disk everything else is on: if it dies, the copies are gone, too. The owner can choose another one in Settings under Backups." : "";
    const lines = copies.slice(0, SHOWN).map((copy) => {
      const { choices, missing, tooBig } = viewOf(copy, services);
      const nameOf = nameIn(copy, services);
      const inside = choices.filter(({ app }) => may(app)).map(({ name, gone }) => `"${name}"${gone ? " (deleted since)" : ""}`).join(", ");
      const about = copy.reason === "before" ? `how ${copy.only.length ? copy.only.filter(may).map((app) => `"${nameOf(app)}"`).join(", ") || "an app" : "everything"} was before something was put back` : "everything";
      const lost = allowedProjects(actor) !== "all" ? "" : [
        missing.length ? `. NOT in it: ${missing.join(", ")}` : "", tooBig.length ? `. Left out, because it is big and belongs to no app: ${tooBig.join(", ")}` : "",
      ].join("");
      return `- ${copy.id}: ${moment(copy.startedAt)}, ${about}, ${size(copy.bytes)}, ${testWords(copy.test, (part) => { const owner = copy.parts.find(({ name }) => name === part)?.owner ?? part; return ownersOf(owner).filter(may).map(nameOf).join(", ") || "an app"; })}. Can be put back: ${inside || "nothing"}${lost}`;
    });
    const outside = copies.length ? unkeptWords(unkeptOf(services).filter(({ app }) => may(app))) : "";
    return {
      ok: true, summary: "Looked at your copies",
      text: `${rule} They are kept in ${shown}.${disk}\n${lines.length ? `${lines.join("\n")}${copies.length > SHOWN ? `\nand ${copies.length - SHOWN} older ones` : ""}` : "There is no copy yet."}${outside && `\nThe last copy: ${outside}. An app can also lose that when it stops or gets a new version, unless it gets storage for it.`}`,
    };
  },
});

const backupNow = tool<Record<string, never>>({
  name: "backup_now", title: "Make a copy of everything", risk: "change",
  project: null, // it touches every app, and names the one that didn't work
  description: "Copies all apps with their saved data and settings right now, and tests the copy. Takes minutes. For example before a change that could go wrong.",
  input: { type: "object", properties: {} },
  doing: () => "Making a copy of everything",
  async plan() {
    const { shown } = await placeOf(getSettings("backup").folder);
    return { title: "Make a copy of everything", risk: "change", verb: "Make it", target: { kind: "computer", id: "backup", name: "This computer" }, lines: [`Copy every app with its saved data and settings to ${shown}, and test the copy`, "Each app stands still for a moment while it is copied"] };
  },
  run: (_input, context) => seen(makeCopy("owner"), context, "Made a copy of everything"),
});

interface Restore { app: string; copy?: string; with_database?: boolean }

const restoreBackup = tool<Restore>({
  name: "restore_backup", title: "Put an app back as it was", risk: "danger",
  description: "Puts the saved data of one app back as it was in a copy; a deleted app comes back completely. Everything saved in it since then is lost. The owner is always asked.",
  input: {
    type: "object", required: ["app"],
    properties: {
      app: { type: "string", description: "Name of the app or database", maxLength: 120 },
      copy: { type: "string", description: "Which copy: its name from list_backups. Default: the newest good one that has this app", maxLength: 40 },
      with_database: { type: "boolean", description: "Also put back the database this app uses. Default true" },
    },
  },
  doing: ({ app }) => `Putting ${app} back as it was`,
  async plan(input, { actor }) {
    const { plan, target } = await whatToPutBack(input, actor);
    const lines = [...plan.lines, ...await lostFor(plan)];
    return { title: plan.title, why: plan.why, lines, risk: "danger", final: true, verb: plan.verb, target, stamp: JSON.stringify([plan.copy.id, plan.apps, plan.gone, lines.length]) };
  },
  async run(input, context) {
    const { plan, target } = await whatToPutBack(input, context.actor);
    return seen(await putBack(plan.copy.id, plan.apps), context, plan.title, target);
  },
});

async function whatToPutBack({ app: words, copy: id, with_database = true }: Restore, actor: Actor) {
  if (/^(everything|all|all apps)$/i.test(words.trim())) {
    throw new Refusal("Only the owner can put everything back, in Settings under Backups: this conversation would go back in time with it. Here it works for one app after the other.");
  }
  const { services, may } = await sight(actor);
  // An app that was deleted is only in the copies.
  const today = await findApp(words, actor).catch((error: unknown) => { if (allowedProjects(actor) !== "all") throw error; return null; });
  const wanted = plainName(words);
  const choicesIn = (copy: Copy) => viewOf(copy, services).choices.filter(({ app, name }) => may(app) && (today ? app === today.appName : plainName(name) === wanted || app === words.trim()));
  const all = listCopies();
  const asked = id ? all.filter((copy) => copy.id === id.trim()) : all.filter(({ reason, test }) => reason !== "before" && test?.state !== "failed");
  if (id && !asked.length) throw new Refusal(`There is no copy "${id.slice(0, 40)}". Look at them with list_backups.`);
  const copy = asked.find((one) => choicesIn(one).some(({ app }) => isGood(one, app))) ?? asked.find((one) => choicesIn(one).length);
  if (!copy && today && keepsBeside(today) && asked.some(hasSettings)) throw new Refusal(`${besideWords([today.name])} The owner can do that in Settings under Backups.`);
  if (!copy) throw new Refusal(`There is no copy of anything called "${words.slice(0, 80)}". Look at them with list_backups.`);
  const found = choicesIn(copy);
  if (found.length > 1) throw new Refusal(`There are ${found.length} with this name in the copy. Say which one: ${found.map(({ app, project }) => `"${app}" (${project})`).join(" or ")}.`);
  const [{ app, name, kind, project }] = found;
  let plan = await planRestore(copy.id, [app]);
  const also = plan.also.filter((one) => may(one.app));
  if (with_database && also.length) plan = await planRestore(copy.id, [app, ...also.map((one) => one.app)]);
  const target: Target = today ? { kind: today.kind, id: today.id, name: today.name, project: today.projectName } : { kind: kind === "database" ? "database" : "application", id: app, name, project };
  return { plan, target };
}

export const backupTools: readonly Tool[] = [listBackups, backupNow, restoreBackup];
