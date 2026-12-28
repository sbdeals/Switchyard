/**
 * Sets a kit up: one button, and at the end somebody can use it.
 *
 * The order is what keeps strangers out. Such an app belongs to whoever opens
 * it first, so it runs without an address until it has its owner. Every password
 * is in the vault before it is used, and every step looks first whether it was
 * done already: when somebody stops it, or the computer is switched off, a
 * second press goes on from there.
 */
import "server-only";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { appUrl } from "../app-url";
import { refreshTools } from "../assistant/runtime";
import { isHostIpv4, isPrivateIpv4 } from "../auto-domains";
import { ensureBox, ensureImage, ownContainer, removeBox, runInBox } from "../containers";
import { actAs } from "../core/actor";
import { asOneAction } from "../core/grouping";
import { runningJob, startJob } from "../core/jobs";
import { publish } from "../core/live";
import { Refusal } from "../core/route";
import type { Actor, Job } from "../core/types";
import { secretValues } from "../core/vault";
import { diagnoseDeployment } from "../deploy-diagnosis";
import { readRunState } from "../docker-tasks";
import { composeAction, createCompose, createComposeDomain, readDeploymentLogs, request, saveComposeEnvironment, updateComposeFile, withSystemSession, type Service } from "../dokploy";
import { createTextRedactor } from "../error-redaction";
import { addressFor } from "../gateway/places";
import { domainsOf, forgetWorkspace, plainName, systemWorkspace } from "../gateway/workspace";
import { waitForPage } from "../watch/page-check";
import { clearPreviousBox } from "./boxes";
import { fileOf, KITS, PARTS, type KitId, type PartId } from "./catalogue";
import { filmsFile } from "./films-file";
import { hasData, networksOf, roomFor } from "./machine";
import { placeOf, scanLanguages, type Place } from "./place";
import { roomWords } from "./room";
import { appOf, changeKit, changePart, forgetSecrets, kitState, keepSecret, ownSecret, partState, readSecret, type Here } from "./state";

const MB = 1024 * 1024;
const DEPLOY_MS = 15 * 60_000;
const PAGE_MS = 10 * 60_000;
/** Where a router of ours can sit: the networks that Docker gives away. */
const NEAR = ["172.16.0.0/12", "10.0.0.0/8", "192.168.0.0/16"];

/** Moves the bar. `share`: how much of this app is done. */
interface Stage { signal: AbortSignal; say(share: number, note: string): void }

const pause = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  signal?.throwIfAborted();
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

/** What the names of its words are called in the first form. */
const lower = (name: string) => `${name[0].toLowerCase()}${name.slice(1)}`;

// ---- one app ------------------------------------------------------------------------------------------------------

/** The app of this part in Dokploy. Made if it isn't there, in the kit's own project. */
async function appFor(part: PartId): Promise<Service> {
  const { kit, app } = PARTS[part];
  const { projects, services } = await systemWorkspace({ maxAgeMs: 0 });
  const there = appOf(part, services);
  if (there) {
    const [address] = domainsOf(there);
    changeKit(kit, (now) => { now.projectId = there.projectId; });
    changePart(part, { composeId: there.id, appName: there.appName, ...(address && { domain: { ...(partState(part) as Here).domain, host: address.host, https: address.https } }) });
    return there;
  }
  const { projectId } = kitState(kit);
  const isEmpty = (id: string) => !services.some((service) => service.projectId === id);
  const { name } = KITS[kit];
  // An empty one with this name is left from an attempt that was cut off, or the owner made it for this.
  let project = projects.find((one) => one.projectId === projectId) ?? projects.find((one) => plainName(one.name) === plainName(name) && isEmpty(one.projectId));
  if (!project) {
    const isFree = (wanted: string) => !projects.some((one) => plainName(one.name) === plainName(wanted));
    const free = [name, `${name} kit`, ...Array.from({ length: 50 }, (_, i) => `${name} kit ${i + 2}`)].find(isFree)!;
    const made = await request<{ project: { projectId: string }; environment: { environmentId: string; name: string } }>("project.create", { method: "POST", body: { name: free } });
    project = { projectId: made.project.projectId, name: free, environments: [made.environment] };
  }
  changeKit(kit, (now) => { now.projectId = project.projectId; });

  const names = new Set(services.map((one) => plainName(one.name)));
  const called = [app, ...Array.from({ length: 50 }, (_, i) => `${app} ${i + 2}`)].find((one) => !names.has(plainName(one)))!;
  const environment = project.environments.find(({ isDefault }) => isDefault) ?? project.environments[0];
  const id = await createCompose(called, environment.environmentId, fileOf(part));
  changePart(part, { composeId: id });
  forgetWorkspace();
  const made = (await systemWorkspace({ maxAgeMs: 0 })).services.find((one) => one.id === id);
  if (!made) throw new Error(`${called} was made and isn't in the list.`);
  changePart(part, { appName: made.appName });
  return made;
}

/** What a television at home is told: only where everybody in this network may come in. */
function screensAddress(): string | null {
  const ip = process.env.SWITCHYARD_HOST_IP?.trim() ?? "";
  return isHostIpv4(ip) && isPrivateIpv4(ip) ? `http://${ip}:${PARTS.films.port}` : null;
}

function variablesOf(part: PartId, { domain }: Here, { timeZone, dates, language }: Place, screens: string | null): string {
  const all: Record<PartId, Record<string, string>> = {
    films: { HOME_ADDRESS: screens ?? appUrl(domain) },
    lights: { TZ: timeZone },
    papers: { ADDRESS: appUrl(domain), OWNER_PASSWORD: part === "papers" ? ownSecret(part, "owner") : "", SECRET_KEY: part === "papers" ? ownSecret(part, "seal") : "", TZ: timeZone, DATE_ORDER: dates, LANGUAGE: scanLanguages(language) },
  };
  return Object.entries(all[part]).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join("\n");
}

/** The status of a refusal when a port of this computer belongs to somebody else. */
const TAKEN = 409;

/** Starts the app as it is described now, and waits until that is done. */
export async function start(part: PartId, composeId: string, signal?: AbortSignal): Promise<void> {
  interface Deployment { deploymentId: string; status: string; errorMessage?: string | null }
  const list = () => request<Deployment[]>(`deployment.allByType?id=${encodeURIComponent(composeId)}&type=compose`);
  const before = new Set((await list()).map(({ deploymentId }) => deploymentId));
  await composeAction(composeId, "deploy");
  forgetWorkspace();
  for (const end = Date.now() + DEPLOY_MS; Date.now() < end; await pause(1000, signal)) {
    const now = (await list()).find(({ deploymentId }) => !before.has(deploymentId));
    if (!now || ["running", "queued", "idle"].includes(now.status)) continue;
    forgetWorkspace();
    if (now.status === "done") return;
    const log = await readDeploymentLogs(now.deploymentId).catch(() => "") || now.errorMessage || "";
    if (/port is already allocated|address already in use/i.test(log)) throw new Refusal(`Another program on this computer already uses the port that ${PARTS[part].app} needs.`, TAKEN);
    const { cause, fix } = diagnoseDeployment(log);
    throw new Refusal(`${PARTS[part].app} could not be started: ${lower(cause)}.${fix ? ` ${fix}` : ""}`);
  }
  throw new Refusal(`${PARTS[part].app} still isn't started after ${DEPLOY_MS / 60_000} minutes. Look at its page to see what it is doing.`);
}

// ---- the program that sets it up -----------------------------------------------------------------------------------

type Found = Record<string, string | number | boolean | null>;

/** Runs door/kit.mjs in a box of its own on these networks. What it is given goes in as text and is written down nowhere. */
export async function runProgram(part: PartId, networks: string[], input: object, { signal, note }: { signal?: AbortSignal; note?: (text: string) => void } = {}): Promise<Found> {
  const box = `switchyard-kit-${part}` as const;
  const program = await readFile(path.join(/*turbopackIgnore: true*/ process.cwd(), "door", "kit.mjs"), "utf8");
  const image = (await ownContainer())?.image ?? "node:22-alpine";
  await ensureImage(image, undefined, signal);
  await clearPreviousBox(box);
  try {
    await ensureBox({
      name: box, image, networks, entrypoint: ["tail", "-f", "/dev/null"], user: "65534:65534", workdir: "/", readOnly: true, init: true, memoryMb: 256, pids: 64, stopSeconds: 1,
    });
    const { out, err } = await runInBox(box, ["node", "--input-type=module", "-e", program], {
      input: Buffer.from(JSON.stringify(input)), signal,
      onLine: (line) => { try { const said = JSON.parse(line) as { note?: string }; if (said.note) note?.(said.note); } catch { /* not for us */ } },
    });
    const { done, problem, failed } = JSON.parse(out.trim().split("\n").at(-1) || "{}") as { done?: Found; problem?: string; failed?: string };
    if (done) return done;
    if (problem) throw new Refusal(problem);
    throw new Error(createTextRedactor(secretValues(), "it failed")(failed ?? (err.trim() || "the program ended without a word")).slice(0, 400));
  } finally {
    await removeBox(box);
  }
}

/** First account, library, the assistant's own user. All of it before anybody else can open it. */
async function claim(part: PartId, here: Here, { timeZone, country, language, currency, units }: Place, { signal, say }: Stage): Promise<void> {
  const { app, service, port } = PARTS[part];
  const container = `${here.appName}-${service}-1`;
  const networks = await networksOf(container);
  if (!networks.length) throw new Refusal(`${app} was started and isn't there anymore. Press the button again.`);
  const wishes = {
    at: `http://${container}:${port}`, owner: { username: "owner", password: ownSecret(part, "owner") }, key: readSecret(part, "key"),
    ...(part === "films" && { do: "films", family: { username: "Family", password: ownSecret(part, "family") }, title: "Home films", language, country }),
    ...(part === "lights" && { do: "lights", home: { location_name: "Home", time_zone: timeZone, country, language, currency, unit_system: units }, proxies: NEAR }),
    ...(part === "papers" && { do: "papers", currency }),
  };
  const since = Date.now();
  const { key, familyKey, ...ids } = await runProgram(part, networks.slice(0, 1), wishes, { signal, note: (text) => say(0.75, lower(text)) }).catch(async (error) => {
    signal.throwIfAborted();
    if (error instanceof Refusal) throw error;
    console.error(`[kits] setting up ${app}:`, error instanceof Error ? error.message : error);
    const run = await readRunState({ kind: "compose", appName: here.appName!, composeType: "docker-compose" }, since, "first").catch(() => null);
    throw new Refusal(run?.reason ? `${app} doesn't stay on. ${run.reason}.` : `${app} is running, but it didn't let itself be set up. Press the button again: it goes on where it stopped.`);
  });
  keepSecret(part, "key", key as string);
  if (part === "films") keepSecret(part, "familyKey", familyKey as string | null);
  changePart(part, { ids: ids as Here["ids"], refused: undefined });
}

async function open(part: PartId, service: Service, here: Here, place: Place, { signal, say }: Stage): Promise<void> {
  const { app, port } = PARTS[part];
  if (!domainsOf(service).length) await createComposeDomain(service.id, PARTS[part].service, here.domain.host, port, here.domain);
  let screens = part === "films" ? screensAddress() : null;
  if (part === "films") await changeFilms(service.id, here.folders, screens !== null);
  try {
    await start(part, service.id, signal);
  } catch (error) {
    if (!(error instanceof Refusal && error.status === TAKEN) || !screens) throw error;
    // Televisions can use its ordinary address as well. Not every one of them likes the long name.
    screens = null;
    await changeFilms(service.id, here.folders, false);
    await saveComposeEnvironment(service.id, variablesOf(part, here, place, null));
    await start(part, service.id, signal);
  }
  if (part === "films") changePart(part, { screens });
  say(0.95, "waiting until its page opens");
  const live = (await systemWorkspace({ maxAgeMs: 0 })).services.find(({ id }) => id === service.id);
  const page = await waitForPage(live ? domainsOf(live)[0] ?? here.domain : here.domain, { signal, forMs: PAGE_MS });
  // The certificate of a new address can take a few minutes more.
  if (!page.ok && page.state !== "certificate") throw new Refusal(`${app} is set up, but its page ${page.words}. Press the button again in a few minutes.`);
}

export async function changeFilms(composeId: string, folders: Here["folders"], door: boolean): Promise<void> {
  const { composeFile } = await request<{ composeFile: string }>(`compose.one?composeId=${encodeURIComponent(composeId)}`);
  const next = filmsFile(composeFile, { folders, door });
  if (next !== composeFile) await updateComposeFile(composeId, next);
}

async function setUp(part: PartId, place: Place, stage: Stage): Promise<void> {
  const { images, app } = PARTS[part];
  // What takes longest and can't break anything comes first.
  const whole = images.reduce((sum, { mb }) => sum + mb, 0);
  let fetched = 0;
  for (const { image, mb } of images) {
    await ensureImage(image, (text, _progress, bytes = 0) => stage.say(0.6 * Math.min(1, (fetched + Math.min(mb, bytes / MB)) / whole), text === "Unpacking it" ? "unpacking it, which takes a minute or two" : `fetching it, ${text}`), stage.signal)
      .catch((error) => { stage.signal.throwIfAborted(); console.error(`[kits] fetching ${image}:`, error instanceof Error ? error.message : error); throw new Refusal(`${app} could not be fetched. Is this computer connected to the internet? Press the button again: it goes on where it stopped.`); });
    fetched += mb;
  }
  stage.say(0.6, "starting it");
  if (!partState(part)) {
    if (!(await hasData(part))) forgetSecrets(part);
    const { host, https, certificateType } = await addressFor(part);
    changePart(part, { where: "here", state: "making", composeId: null, appName: null, domain: { host, https, certificateType }, folders: [], screens: null, ids: {} });
  }
  const service = await appFor(part);
  const here = partState(part) as Here;
  // Those that it has already belong to the owner, or came back with it from a copy.
  if (!service.env) await saveComposeEnvironment(service.id, variablesOf(part, here, place, part === "films" ? screensAddress() : null));
  await start(part, service.id, stage.signal);
  stage.say(0.7, "waiting until it answers");
  await claim(part, here, place, stage);
  stage.say(0.85, "giving it its address");
  await open(part, service, here, place, stage);
  stage.signal.throwIfAborted();
  changePart(part, { state: "ready" });
  publish({ type: "apps" });
}

// ---- the whole kit ------------------------------------------------------------------------------------------------

/**
 * All that changes a kit is a job, and only one runs at a time. None while a
 * copy is being put back: an app that was deleted is only in the list again at
 * the end of that, and a second one would be made on the same data.
 */
export function oneAtATime(kit: KitId): void {
  if (runningJob("kit", kit)) throw new Refusal(`${KITS[kit].name} is being changed right now. Wait until that is done.`, 409);
  if (runningJob("restore")) throw new Refusal("Something is being put back from a copy right now. Try again when that is done.", 409);
}

export interface Wishes { parts: PartId[]; language?: unknown; timeZone?: unknown }

export async function installKit(kit: KitId, wishes: Wishes, by: Actor): Promise<Job> {
  const { name } = KITS[kit];
  const running = runningJob("kit", kit);
  if (running) return running;
  oneAtATime(kit);
  const parts = KITS[kit].parts.filter((part) => wishes.parts.includes(part));
  if (!parts.length) throw new Refusal("Choose at least one of them.");
  const theirs = parts.find((part) => partState(part)?.where === "elsewhere");
  if (theirs) throw new Refusal(`${PARTS[theirs].app} is connected to one of your own. Disconnect that first.`);
  const { problem } = roomWords(await roomFor(kit, parts), parts);
  if (problem) throw new Refusal(problem);
  const place = kitState(kit).place ?? placeOf(wishes.language, wishes.timeZone);

  return startJob({ kind: "kit", subject: kit, title: `Setting up ${name}` }, async (job) => {
    changeKit(kit, (now) => { now.place = place; });
    const what = parts.map((part) => PARTS[part].app).join(" and ");
    await withSystemSession(() => actAs(by, () => asOneAction({ actor: by, action: "kit.install", title: `Set up ${what}`, target: { kind: "kit", id: kit, name } }, async () => {
      try {
        for (const [i, part] of parts.entries()) {
          await setUp(part, place, { signal: job.signal, say: (share, note) => job.progress((i + share) / parts.length, `${PARTS[part].app}: ${note}`) });
        }
      } catch (error) {
        throw job.signal.aborted ? new Refusal("It was stopped before it was finished.") : error;
      }
    })));
    await refreshTools();
    return `${what} ${parts.length > 1 ? "are" : "is"} ready`;
  });
}
