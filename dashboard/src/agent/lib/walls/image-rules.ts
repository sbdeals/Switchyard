/**
 * An app gets its addresses from Switchyard, or from the file that its owner
 * wrote. An image can bring rules for the router along as well, and nobody sees
 * those: with them it opens a private app to everybody, or takes the address of
 * another one. For a single app, settle.ts keeps the router from reading them.
 * In a stack the router has to read labels, so a part with such rules doesn't start.
 */
import "server-only";
import { recordActivity } from "../core/activity";
import { SYSTEM } from "../core/actor";
import { changeSettings, getSettings } from "../core/settings";
import { systemWorkspace, targetOf } from "../gateway/workspace";
import { followed, removeContainer, type Followed } from "./docker";
import { own } from "./keeper";
import { readProjects } from "./projects";
import { settleLabels } from "./settle";

/** What a rule is about: "http.routers.shop". */
const about = (label: string): string[] => { const found = /^traefik\.((?:http|tcp|udp|tls)\.\w+\.[^.]+)/i.exec(label); return found ? [found[1].toLowerCase()] : []; };

/** The rule that comes with its image and changes who is served where. Null: there is none. */
export function rulesOf(one: Followed, all: readonly Followed[]): string | null {
  const fromImage = (label: string) => one.image[label] === one.labels[label];
  const labels = Object.keys(one.labels);
  // Somebody who changes one word of a rule knows it.
  const known = new Set(labels.filter((label) => !fromImage(label)).flatMap(about));
  const brought = labels.filter((label) => about(label).some((name) => !known.has(name)));
  const elsewhere = new Set(all.filter(({ appName }) => appName !== one.appName).flatMap((other) => Object.keys(other.labels).flatMap(about)));
  const bold = brought.find((label) => /^traefik\.(\w+\.routers|tls)\./i.test(label) || about(label).some((name) => elsewhere.has(name)));
  if (bold || labels.some((label) => /^traefik\.\w+\.routers\./i.test(label))) return bold ?? null;
  // Without any rule, the router makes one from its name.
  return labels.find((label) => /^traefik\.enable$/i.test(label) && fromImage(label)) ?? null;
}

interface Kept { at: number; part: string; rule: string }
const g = globalThis as unknown as { __switchyardKeptOut?: Map<string, Kept> };
const kept = (g.__switchyardKeptOut ??= new Map());

const why = ({ part, rule }: Kept): string => `Its part “${part}” didn't start, because its image brings a rule for the router along (${rule}). With that it could take the address of another app. `
  + "Take the labels that begin with “traefik.” out of its Dockerfile, or choose another image. An app gets its address from Switchyard.";

/** Why a part of this stack didn't start since then. */
export function keptOut(appName: string, since: number): string | null {
  const last = kept.get(appName);
  return last && last.at >= since ? why(last) : null;
}

/** Docker Compose writes this down itself, whatever a file or an image says. */
const isDokploys = ({ labels }: Followed): boolean => labels["com.docker.compose.project.working_dir"]?.startsWith("/etc/dokploy/compose/") ?? false;

/** Takes away the parts of stacks whose image makes rules of its own. The first time, it only writes down which there are: an update breaks nothing. */
export async function keepOut(): Promise<void> {
  const all = await followed();
  const bold = all.flatMap((one) => { const rule = rulesOf(one, all); return rule ? [{ ...one, rule }] : []; });
  const { heeded } = getSettings("walls");
  if (heeded === null) return void changeSettings("walls", { heeded: [...new Set(bold.map(({ appName }) => appName))] });
  for (const one of bold.filter(({ kind, part, appName }) => kind === "container" && part && !heeded.includes(appName))) {
    // Somebody started it without Dokploy, so it isn't ours to end.
    if (!isDokploys(one)) continue;
    // Whoever made the image chose this name. It is for reading, not for talking to an assistant.
    const last: Kept = { at: Date.now(), part: one.part!, rule: one.rule.replace(/[^\w.@-].*$/, "…").slice(0, 90) };
    kept.set(one.appName, last);
    await removeContainer(one.id);
    const service = (await systemWorkspace({ maxAgeMs: 0 }).catch(() => null))?.services.find(({ appName }) => appName === one.appName);
    recordActivity({
      actor: SYSTEM, action: "walls.keep-out", title: `Kept “${one.part}” of ${service?.name ?? one.appName} from starting`, detail: why(last), target: service ? targetOf(service) : null, result: "failed",
    });
  }
}

let told = false;
/** Tells Dokploy to keep the router from reading what the images of apps say. New ones hear it from the keeper. */
export async function tellApps(): Promise<void> {
  if (told || getSettings("walls").heeded === null) return;
  const apps = (await own(readProjects)).flatMap((project) => project.apps);
  for (const { id } of apps.filter(({ kind, remote }) => kind === "application" && !remote)) await own(() => settleLabels(id));
  told = true;
}
