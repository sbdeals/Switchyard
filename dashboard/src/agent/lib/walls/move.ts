/**
 * Moves a project behind a wall, or out again, while it runs. The order is what
 * keeps it running: first everything that asks others is on both sides, then
 * what it asks for changes sides, then nobody needs the old side any more.
 */
import "server-only";
import { asOneAction, currentGroup } from "../core/grouping";
import { runningJob, startJob, type JobHandle } from "../core/jobs";
import { publish } from "../core/live";
import { Refusal } from "../core/route";
import { changeSettings, getSettings } from "../core/settings";
import type { Actor, Job } from "../core/types";
import { quietly, type AppDomain, type Service } from "../dokploy";
import { refuseWhilePutBack } from "../backup/hold";
import { redactErrorMessage } from "../error-redaction";
import { lossWords } from "../gateway/losing";
import { domainsOf, systemWorkspace } from "../gateway/workspace";
import { whatGetsLost } from "../loss";
import { checkPage, waitForPage } from "../watch/page-check";
import { DidNotStart, arrived, connect, disconnect, leadVisitors, look, switchService, type Look, type Place } from "./docker";
import { own } from "./keeper";
import { SHARED_NETWORK, isWall, wallOf } from "./names";
import { ensureNetwork, listNetworks, removeNetworks } from "./networks";
import { readProject, readSaved, updating, type App, type Project } from "./projects";
import { connectRouter, networksOf } from "./router";
import { settle, tryWall, type Mode } from "./settle";
import { forgetWalls, judge } from "./state";
import { moving, namesOf } from "./words";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** The router takes in what is new after two seconds at most. */
const ROUTER_MS = 3_000;
/** How long an update of an app may hold up the move. */
const BUSY_MS = 3 * 60_000;

/** An app that starts in its new place may need this long until it answers. */
const PAGE_MS = 60_000;

const isDatabase = ({ kind }: App) => kind !== "application" && kind !== "compose";

/** What runs, by app and part: the containers of a stack can be others afterwards. */
const running = ({ places }: Look) => new Set(places.filter((place) => place.running).map(({ appName, part }) => `${appName}/${part ?? ""}`));

const projectOr404 = (id: string): Promise<Project> =>
  own(() => readProject(id)).catch(() => { throw new Refusal("There is no such project anymore.", 404); });

/** The owner's list, or what the assistant calls, starts it here. It goes on when they look somewhere else. */
export async function moveProject(id: string, walled: boolean, actor: Actor): Promise<Job> {
  if (runningJob("walls", id)) throw new Refusal("The wall around this project is changing already.", 409);
  const project = await projectOr404(id);
  refuseWhilePutBack(...project.apps);
  await own(listNetworks);
  const did = walled ? `Put a wall around ${project.name}` : `Took the wall around ${project.name} down`;
  const target = { kind: "project" as const, id, name: project.name };
  // What an assistant does is written down already.
  const writeDown = <T>(work: () => Promise<T>): Promise<T> => currentGroup() ? work()
    : asOneAction({ actor, action: walled ? "walls.up" : "walls.down", title: did, target }, work).then(({ value }) => value);
  return startJob({ kind: "walls", subject: id, title: moving(project.name, walled) },
    (job) => own(async () => {
      try {
        return await writeDown(() => move(id, walled, job));
      } finally {
        forgetWalls();
        publish({ type: "apps" });
      }
    }));
}

async function move(id: string, walled: boolean, job: JobHandle): Promise<string> {
  let project = await calm(id, job, " Nothing has changed yet.");
  for (const app of walled ? project.apps : []) {
    if (app.kind === "compose" && !app.remote) await tryWall(app.id).catch((error) => { throw error instanceof Refusal ? new Refusal(`Nothing has changed yet. ${error.message}`) : error; });
  }
  const [ran, pages] = [running(await look()), await openPages(id)];
  // Before anything moves, so that whatever starts from now on goes the same way.
  const others = getSettings("walls").open.filter((one) => one !== id);
  changeSettings("walls", { open: walled ? others : [...others, id] });
  try {
    if (walled) await ensureNetwork(wallOf(id));
    // Again, if something started on the old side in the meantime.
    for (let round = 1; ; round += 1) {
      await step(project, walled, job);
      project = await calm(id, job);
      const left = stillOutside(project, await look(), walled);
      if (!left.length) break;
      if (round === 3) throw new Error(`still on the old side: ${left.map(({ appName }) => appName).join(", ")}`);
    }
    if (!walled) await removeNetworks([wallOf(id)]);
  } catch (error) {
    if (!job.signal.aborted && !(error instanceof DidNotStart)) console.warn("[walls] a move stopped:", redactErrorMessage(error, "failed"));
    throw new Refusal(whatNow(project, await look(), ran, walled, error));
  }
  const said = walled ? `${project.name} is walled off` : `${project.name} is open to the other projects`;
  if (pages.length) job.progress(null, "Looking whether every page still opens");
  const lost = (await Promise.all(pages.map(async (page) => ({ ...page, ...await waitForPage(page.address, { signal: job.signal, forMs: PAGE_MS }) })))).filter(({ ok }) => !ok);
  if (!lost.length) return said;
  const [their, them] = lost.length > 1 ? ["their logs", "them"] : ["its log", "it"];
  throw new Refusal(`${said}, but the page${lost.length > 1 ? "s" : ""} of ${namesOf(lost.map(({ name }) => name))} ${
    lost.length > 1 ? "don't open anymore" : `doesn't open anymore: it ${lost[0].words}`}. Look at ${their}, or try to deploy ${them} again.`);
}

/** What was broken before isn't the wall's doing. */
async function openPages(id: string): Promise<{ name: string; address: AppDomain }[]> {
  const { services } = await systemWorkspace();
  const pages = services.filter(({ projectId, serverId }) => projectId === id && !serverId).flatMap((service) => domainsOf(service).slice(0, 1).map((address) => ({ name: service.name, address })));
  const open = await Promise.all(pages.map(async ({ address }) => (await checkPage(address)).ok));
  return pages.filter((_, i) => open[i]);
}

/**
 * The networks that an app has to get away from. On the wall of another project
 * it is when somebody took it here from there in Dokploy. A container that was
 * made with the wall keeps its place there when that comes down, and only joins
 * the others: Docker couldn't start it again otherwise. Nobody else is there.
 */
const oldSideOf = (id: string, walled: boolean) => ({ home, networks }: Place): string[] => networks.filter((network) =>
  walled ? network === SHARED_NETWORK || (isWall(network) && network !== wallOf(id)) : network === wallOf(id) && !(network === home && networks.includes(SHARED_NETWORK)));

const stillOutside = (project: Project, { places }: Look, walled: boolean): App[] =>
  project.apps.filter((app) => places.some((place) => place.appName === app.appName && oldSideOf(project.id, walled)(place).length));

/** An update that runs now would put its app back where it was when it began. */
async function calm(id: string, job: JobHandle, soFar = ""): Promise<Project> {
  for (const since = Date.now(); ; await pause(2_000)) {
    job.signal.throwIfAborted();
    const project = await readProject(id);
    const busy = await updating(project.apps);
    if (!busy.length) return project;
    const names = namesOf(busy.map(({ name }) => name));
    if (Date.now() - since > BUSY_MS) throw new Refusal(`${names} ${busy.length > 1 ? "are" : "is"} still being updated.${soFar} Try again when that is done.`, 409);
    job.progress(null, `Waiting for the update of ${names}`);
  }
}

/** Docker watches a new copy for some seconds before it calls it well. */
const SWITCH_S = 11;
interface Work { app: App; seconds: number; run(): Promise<void> }

function workFor(project: Project, walled: boolean, seen: Look, signal?: AbortSignal): Work[] {
  const [to, after]: [string, Mode] = walled ? [wallOf(project.id), "wall"] : [SHARED_NETWORK, "open"];
  const oldOf = oldSideOf(project.id, walled);
  const local = project.apps.filter(({ remote }) => !remote);
  const placesOf = (app: App) => seen.places.filter((place) => place.appName === app.appName && oldOf(place).length);
  const stacks = local.filter(({ kind }) => kind === "compose");
  const pages = local.filter(({ kind }) => kind === "application");

  const change = (app: App, mode: Mode, networks: (place: Place) => string[]): Work => ({
    app, seconds: placesOf(app).some(({ running: runs }) => runs) ? SWITCH_S : 0,
    run: async () => {
      await settle(app.kind, app.id, mode);
      for (const place of placesOf(app)) {
        await switchService(place.id, networks(place), { signal });
        place.networks = networks(place);
      }
    },
  });
  const both = ({ networks }: Place) => [...new Set([...networks, to])];
  const over = (place: Place) => [...new Set([...place.networks.filter((name) => !oldOf(place).includes(name)), to])];

  // Nobody else has to go on reaching a single app of a project.
  const alone = local.filter((app) => placesOf(app).length).length < 2;
  return [
    ...(alone ? [] : pages.filter((app) => placesOf(app).some(({ networks }) => !networks.includes(to))).map((app) => change(app, "both", both))),
    ...stacks.filter((app) => placesOf(app).length).map((app) => ({ app, seconds: isSwarmStack(placesOf(app)) ? 2 * SWITCH_S : 1, run: () => meet(app, placesOf(app), to, seen) })),
    ...local.filter(isDatabase).map((app) => change(app, after, over)),
    ...stacks.map((app) => ({ app, seconds: isSwarmStack(placesOf(app)) ? 2 * SWITCH_S : placesOf(app).length ? 4 : 0, run: () => leave(app, placesOf(app), oldOf, to, after) })),
    ...pages.map((app) => change(app, after, over)),
  ];
}

async function step(project: Project, walled: boolean, job: JobHandle): Promise<void> {
  if (walled) {
    const now = await look();
    await connectRouter(now, networksOf(now, project.id, project.apps));
  }
  const work = workFor(project, walled, await look(), job.signal);
  const all = work.reduce((sum, { seconds }) => sum + seconds, 0);
  let done = 0;
  for (const { app, seconds, run } of work) {
    job.signal.throwIfAborted();
    if (seconds) job.progress(done / all, `Moving ${app.name}`);
    await run();
    done += seconds;
  }
}

/** What the owner should know before: what changes, what each app loses, what stands still for a moment, and how long it takes. */
export async function planMove(id: string, walled: boolean): Promise<{ name: string; lines: string[]; loses: Record<string, string>; time: string }> {
  await own(listNetworks);
  const [project, seen, links] = await Promise.all([projectOr404(id), look(), walled ? linksAcross(id) : []]);
  const work = workFor(project, walled, seen);
  const moved = (is: (place: Place) => boolean) => [...new Set(work.filter(({ seconds }) => seconds).map(({ app }) => app))]
    .filter(({ appName }) => seen.places.some((place) => place.appName === appName && is(place)));
  const pausing = moved((place) => place.running && place.pauses);
  // Swarm doesn't move what runs. It makes a new one on the other side.
  const loses = await Promise.all(moved(({ kind }) => kind === "service").map(async (app): Promise<[string, string][]> => {
    const loss = await whatGetsLost({ kind: isDatabase(app) ? "database" : app.kind as "application" | "compose", appName: app.appName, composeType: "stack" }, "deploy");
    return loss.state === "nothing" ? [] : [[app.appName, `${lossWords(loss, "gets lost", app.name)}.`]];
  }));
  const still = (apps: readonly App[], how: string) => apps.length ? [`${namesOf(apps.map(({ name }) => name))} ${apps.length > 1 ? "stand" : "stands"} still for ${how}.`] : [];
  return { name: project.name, loses: Object.fromEntries(loses.flat()), time: howLong(work.reduce((sum, { seconds }) => sum + seconds, 0)), lines: [
    ...(walled ? [
      "Its apps go on reaching each other, and their pages stay open to visitors.",
      "Apps in your other projects can't reach them anymore, and they can't reach those.",
      ...links,
    ] : ["Apps in your other projects can reach its apps and saved data again."]),
    ...still(pausing.filter(({ kind }) => kind !== "compose"), "a few seconds"),
    // Docker Swarm ends all of its parts, twice, and the router looks for the new ones only now and then.
    ...still(pausing.filter(({ kind }) => kind === "compose"), "up to a minute"),
  ] };
}

function howLong(seconds: number): string {
  if (seconds < 5) return "It takes only a moment.";
  if (seconds < 50) return `It takes about ${Math.ceil(seconds / 10) * 10} seconds.`;
  const minutes = Math.round(seconds / 60);
  return minutes < 2 ? "It takes about a minute." : `It takes about ${minutes} minutes.`;
}

/** Who in one project names an app of another one in its settings, and will look for it in vain. */
async function linksAcross(id: string): Promise<string[]> {
  const { services } = await systemWorkspace();
  const mine = services.filter(({ projectId }) => projectId === id);
  const others = services.filter(({ projectId }) => projectId !== id);
  const uses = (from: Service, to: Service) => [from.env, "composeFile" in from ? from.composeFile : ""].some((text) => text?.includes(to.appName));
  return [
    ...others.flatMap((from) => mine.filter((to) => uses(from, to)).map((to) => `${from.name} in ${from.projectName} uses ${to.name}, and stops finding it.`)),
    ...mine.flatMap((from) => others.filter((to) => uses(from, to)).map((to) => `${from.name} uses ${to.name} in ${to.projectName}, and stops finding it.`)),
  ];
}

/** Dokploy hands such a stack to the Swarm as a whole, so it also has to be the one that moves it. */
const isSwarmStack = (places: readonly Place[]) => places.some(({ kind }) => kind === "service");

/** The parts of a stack change networks while they run. Nothing of it stops. */
async function meet(app: App, places: readonly Place[], to: string, { routers }: Look): Promise<void> {
  if (isSwarmStack(places)) return again(app, "both");
  for (const place of places) {
    const { id, part, networks, routed } = place;
    if (!networks.includes(to)) await connect(to, id, part ? [part] : []);
    // Off the shared network, the router may look for it on any other.
    if (routed) for (const router of routers) for (const name of networks) if (!router.networks.includes(name)) await connect(name, router.id);
    place.networks = [...new Set([...networks, to])];
  }
}

async function leave(app: App, places: readonly Place[], oldOf: (place: Place) => string[], to: string, after: Mode): Promise<void> {
  if (isSwarmStack(places)) return again(app, after);
  await settle(app.kind, app.id, after);
  const routed = places.filter((place) => place.routed).map(({ id }) => id);
  const letGo = routed.length ? await leadVisitors(routed, to) : null;
  if (letGo) await pause(ROUTER_MS);
  try {
    await Promise.all(places.flatMap((place) => oldOf(place).map((network) => disconnect(network, place.id))));
  } finally {
    await letGo?.();
  }
}

async function again(app: App, mode: Mode): Promise<void> {
  await settle(app.kind, app.id, mode);
  const newest = async () => (await readSaved(app.kind, app.id)).deployments?.[0];
  const standing = async () => (await look()).places.filter(({ appName }) => appName === app.appName).map(({ id, networks }) => `${id} ${networks}`);
  const [before, stood] = [(await newest())?.deploymentId, await standing()];
  await quietly("compose.redeploy", { method: "POST", body: { composeId: app.id } });
  for (const since = Date.now(); ; ) {
    await pause(2_000);
    const update = await newest();
    // It may have to wait for its turn, and until then the newest is the one from before.
    const status = update?.deploymentId === before ? null : update?.status;
    if (status === "done") break;
    if (status === "error" || Date.now() - since > BUSY_MS) throw new DidNotStart(app.appName);
  }
  // Dokploy is done as soon as Docker knows what to do.
  const moved = (await standing()).filter((one) => !stood.includes(one)).map((one) => one.split(" ")[0]);
  await Promise.all(moved.map((id) => arrived(id))).catch((error) => { throw error instanceof DidNotStart ? new DidNotStart(app.appName) : error; });
}

/** After a move that didn't get to its end: what works, what doesn't, and what to do. */
function whatNow(project: Project, seen: Look, ran: ReadonlySet<string>, walled: boolean, error: unknown): string {
  const { outside } = judge(project, seen);
  const inside = project.apps.map(({ name }) => name).filter((name) => !outside.includes(name));
  const runs = running(seen);
  const stopped = project.apps.filter(({ appName }) => [...ran].some((one) => one.startsWith(`${appName}/`) && !runs.has(one))).map(({ name }) => name);
  const failed = error instanceof DidNotStart ? project.apps.find(({ appName }) => appName === error.message)?.name : undefined;
  return [
    walled ? `The wall around ${project.name} isn't finished.` : `The wall around ${project.name} is only half down.`,
    error instanceof Refusal ? error.message : "",
    failed ? `${failed} didn't start in its new place${stopped.includes(failed) ? "" : ", so it is back in its old one"}.` : "",
    outside.length ? `Other projects ${walled ? "still" : "now"} reach ${namesOf(outside)}.` : "",
    inside.length ? `They don't reach ${namesOf(inside)}.` : "",
    stopped.length ? `${namesOf(stopped)} ${stopped.length > 1 ? "don't" : "doesn't"} run right now.` : "Everything that ran before still runs.",
    failed ? `Look at why ${failed} doesn't start, and then try again.` : "You can try again at any time: what is done stays done.",
  ].filter(Boolean).join(" ");
}
