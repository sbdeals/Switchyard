/**
 * What happens around every change that goes to Dokploy. One place, because an
 * app can be made in many ways: a form, the catalogue, a copy of an environment,
 * the assistant. Whoever makes it doesn't have to know about walls.
 */
import "server-only";
import { beingPutBack, refuseWhilePutBack } from "../backup/hold";
import { runningJob } from "../core/jobs";
import { Refusal, SEE_LOG } from "../core/route";
import { changeSettings, getSettings } from "../core/settings";
import { whyItStopped } from "../docker-tasks";
import { hasSystemCredentials, request, withSystemSession, type Keeper } from "../dokploy";
import { redactErrorMessage } from "../error-redaction";
import { MISSES_NETWORK, disconnect, dockerNetworks, giveUpAddress, keepPlace, look, removeNetwork, whatFailed, type Look } from "./docker";
import { stackNetworkOf, wallOf } from "./names";
import { availableNetworks, listNetworks, makeReady, removeNetworks } from "./networks";
import { isKind, readProject, readProjects, readSaved, type App, type Kind } from "./projects";
import { connectRouter, networksOf } from "./router";
import { endpointOf, networksFor, settle } from "./settle";
import { foreignIn } from "./stack";
import { forgetWalls, modeFor } from "./state";

/** After one of these, a new copy of the app runs. */
const STARTS = new Set(["deploy", "redeploy", "dropDeployment", "start", "reload", "rebuild", "saveExternalPort"]);

const warn = (what: string, error: unknown) => console.warn(`[walls] ${what}:`, redactErrorMessage(error, "failed"));

/** With Switchyard's own rights: somebody who may add an app doesn't have to be allowed to make networks. */
export const own = <T>(work: () => Promise<T>): Promise<T> => (hasSystemCredentials() ? withSystemSession(work) : work());

/**
 * Dokploy can hold several organizations, and Switchyard's own account is at
 * home in one of them. What it may not see is left to Dokploy, without a wall:
 * otherwise nobody in the other ones could start anything.
 */
function unlessForeign(error: unknown): null {
  if ((error as { status?: number }).status !== 403) throw error;
  warn("Switchyard's own account can't see this in Dokploy, so there is no wall around it", error);
  return null;
}

/** Without a look at Docker there are no walls, and Dokploy does what it always did. */
const lookOrNull = (): Promise<Look | null> => look().catch((error) => { warn("Docker doesn't answer", error); return null; });

async function join(kind: Kind, id: string, seen: Look, fresh = false): Promise<void> {
  const saved = await readSaved(kind, id);
  if (saved.serverId) return;
  const project = await readProject(saved.environment.projectId);
  let mode = modeFor(project, id, seen, getSettings("walls"));
  // Older Dokploy has neither serviceNetworks nor a network registry. A
  // previously deployed stack doesn't become a new project when Docker loses
  // its containers. Preserve its network choices without rewriting a wall.
  if (mode === "wall" && kind === "compose" && saved.serviceNetworks === undefined &&
      saved.deployments?.some(({ status }) => status === "done") &&
      !seen.networks.some(({ name }) => name === wallOf(project.id) || name === stackNetworkOf(id)) &&
      !foreignIn(saved.composeFile ?? "", []).length && await availableNetworks() === null) {
    mode = "open";
  }
  await settle(kind, id, mode, { saved, fresh });
}

/** Early, because a push to the code of an app can start it without asking us. If it fails, the next start tries again and says so. */
async function joinSoon(kind: Kind, id: unknown): Promise<void> {
  if (typeof id !== "string") return;
  const seen = await lookOrNull();
  if (seen) await own(() => join(kind, id, seen)).catch((error) => warn("could not prepare the network of an app", error));
}

/** Nothing starts in a place where it doesn't belong. */
async function orRefuse<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await own(work);
  } catch (error) {
    if (error instanceof Refusal) throw error;
    warn("could not prepare the network of an app", error);
    throw new Refusal(`Switchyard could not get the network of this app ready, so it didn't start it. Try again. ${SEE_LOG}`, 503);
  }
}

const refuseWhileMoving = (projectId: string): void => {
  if (runningJob("walls", projectId)) throw new Refusal("The wall around this project is changing right now, which takes a minute. Try again after that.", 409);
};

/** What is being put back from a copy, nobody starts, changes or deletes. With a project, before the first of its apps is gone. */
async function leaveAlone(path: string, kind: Kind | null, id: string | undefined, body: Record<string, unknown>): Promise<void> {
  if (!beingPutBack()) return;
  refuseWhilePutBack();
  const apps = kind && id ? [await own(() => readSaved(kind, id)).catch(unlessForeign)]
    : path === "project.remove" ? (await own(() => readProject(String(body.projectId))).catch(unlessForeign))?.apps ?? [] : [];
  refuseWhilePutBack(...apps.filter((app) => app !== null));
}

/** A new copy of the app finds its network, and the router finds the app. */
async function ready(kind: Kind, id: string, verb: string, seen: Look): Promise<void> {
  const saved = await readSaved(kind, id).catch(unlessForeign);
  if (!saved) return;
  const { environment: { projectId }, appName } = saved;
  refuseWhileMoving(projectId);
  await join(kind, id, seen, verb === "deploy" || verb === "redeploy");
  const now = await look();
  const endpoint = kind === "application" ? endpointOf(saved) : null;
  if (endpoint?.Mode === "dnsrr") for (const place of now.places) if (place.appName === appName) await giveUpAddress(place.id, endpoint);
  await makeReady((place) => place.appName === appName, now, networksOf(now, projectId, [{ id, appName }]));
}

/**
 * Dokploy answers with the commands that it tried when a stack doesn't start, and
 * only Docker knows what is wrong. Compose makes the stack's own network anew if
 * it is gone, but not in time for the containers, so those get a second try.
 */
async function startStack<T>(id: string, send: () => Promise<T>, isSecond = false): Promise<T> {
  try {
    return await send();
  } catch (error) {
    // With any other answer, nobody has tried to start it.
    if ((error as { status?: number }).status !== 500) throw error;
    const { name, appName } = await readSaved("compose", id);
    // Docker Desktop can lose Dokploy's working directory while its database
    // survives. The shell never ran, so old container errors can't explain it.
    if (error instanceof Error && /\bspawn \/bin\/sh ENOENT\b/.test(error.message)) {
      throw new Refusal(
        `${name} didn't start. Dokploy couldn't launch Compose. Its deployment folder may be missing. ` +
        "Check the app's mounted files and data first. Redeploying can rebuild the folder from saved settings, but it cannot recover missing data.",
        502,
      );
    }
    const why = await whatFailed(appName).catch(() => null);
    if (!why) throw error;
    if (isSecond || !MISSES_NETWORK.test(why)) throw new Refusal(`${name} didn't start. ${whyItStopped(null, why)}.`, 502);
    await own(() => makeReady((place) => place.appName === appName)).catch((problem) => warn("could not get the networks of a stack ready", problem));
    return startStack(id, send, true);
  }
}

/** Dokploy says yes to a network that is empty or doesn't exist. The app then lands where nothing finds it, or where everybody does. */
async function refuseNoNetwork(kind: Kind, body: Record<string, unknown>): Promise<void> {
  type Claim = { networkIds?: unknown; detachDokployNetwork?: unknown };
  const none = ({ networkIds }: Claim) => Array.isArray(networkIds) && !networkIds.length;
  const alone = kind === "compose"
    ? (Array.isArray(body.serviceNetworks) ? body.serviceNetworks as Claim[] : []).filter(({ detachDokployNetwork }) => detachDokployNetwork === true)
    // An empty list by itself counts too: what was saved before may keep it off the shared one.
    : [body as Claim].filter((claim) => claim.detachDokployNetwork === true || (none(claim) && claim.detachDokployNetwork !== false));
  if (!alone.length) return;
  const [rows, networks] = await Promise.all([own(listNetworks), dockerNetworks()]);
  const fit = new Set(rows.filter(({ name }) => networks.some((network) => network.name === name && network.fit)).map(({ networkId }) => networkId));
  if (alone.some(({ networkIds }) => !Array.isArray(networkIds) || !networkIds.length || !networkIds.every((id) => fit.has(id as string)))) {
    throw new Refusal("Without a network that exists, this app would be cut off from everything. Nothing was changed.");
  }
}

/**
 * Dokploy starts an earlier version with the networks and the ports of its time,
 * but it belongs where the app is now. Found out before, so that it is told so
 * before it runs. The answer does that.
 */
async function placeOf(rollbackId: unknown, { places }: Look): Promise<(() => Promise<void>) | null> {
  const [projects, rows] = await Promise.all([readProjects(), listNetworks()]);
  for (const { kind, id, appName } of projects.flatMap(({ apps }) => apps)) {
    const place = kind === "application" ? places.find((one) => one.appName === appName) : undefined;
    if (!place) continue;
    const saved = await readSaved(kind, id);
    if (!saved.deployments?.some((one) => (one.rollbackId ?? one.rollback?.rollbackId) === rollbackId)) continue;
    refuseWhileMoving(saved.environment.projectId);
    refuseWhilePutBack(saved);
    return keepPlace(place.id, networksFor(saved, rows), endpointOf(saved) ?? undefined);
  }
  return null;
}

/** Whoever uses something ends before it: pages, then what they are made of, then saved data. */
const ORDER = (app: App) => (app.kind === "application" ? 0 : app.kind === "compose" ? 1 : 2);

/** Dokploy only forgets the apps of a project that it deletes. They would run on, and nobody could stop them any more. */
async function clear(projectId: string): Promise<void> {
  // Somebody with few rights may not be shown all of them.
  const { apps } = await own(() => readProject(projectId)).catch(unlessForeign) ?? await readProject(projectId);
  for (const { kind, id } of [...apps].sort((a, b) => ORDER(a) - ORDER(b))) {
    const verb = kind === "application" || kind === "compose" ? "delete" : "remove";
    // As the person who asked for it, so that their rights count and each one is written down.
    await request(`${kind}.${verb}`, { method: "POST", body: { [`${kind}Id`]: id, ...(kind === "compose" ? { deleteVolumes: false } : {}) } });
  }
}

/** Docker needs some seconds to let go of a network, and nobody has to wait for that. Whatever stays is taken away later (start.ts). */
function removeLater(names: readonly string[]): void {
  void own(() => removeNetworks(names)).catch((error) => warn("a network is still there", error)).finally(forgetWalls);
}

/** A stack can't take the networks away that it made while the router stands in them. */
async function freeStack(id: string): Promise<string | null> {
  // As the person who asked for it: whom Dokploy doesn't show the stack, they don't cut it off from its visitors.
  const { appName } = await readSaved("compose", id);
  const seen = await lookOrNull();
  if (!seen) return null;
  for (const { name } of seen.networks.filter(({ stack }) => stack === appName)) {
    for (const router of seen.routers) if (router.networks.includes(name)) await disconnect(name, router.id);
  }
  return appName;
}

function forgetProject(projectId: string): void {
  const { open } = getSettings("walls");
  if (open.includes(projectId)) changeSettings("walls", { open: open.filter((id) => id !== projectId) });
  removeLater([wallOf(projectId)]);
}

async function removeLeftovers(appName: string): Promise<void> {
  for (const { id } of (await dockerNetworks()).filter(({ stack }) => stack === appName)) await removeNetwork(id);
}

const idIn = (field: string, ...from: unknown[]): string | undefined => {
  for (const one of from) {
    const value = (one as Record<string, unknown> | null | undefined)?.[field];
    if (typeof value === "string" && value) return value;
  }
};

export const keeper: Keeper = async (path, body, send) => {
  const [router = "", verb = ""] = path.split("?")[0].split(".");
  const kind = isKind(router) ? router : null;
  const id = kind ? idIn(`${kind}Id`, body) : undefined;
  let freed: string | null = null;
  let putBack: (() => Promise<void>) | null = null;

  await leaveAlone(path, kind, id, body);
  if (kind && verb === "update") await refuseNoNetwork(kind, body);
  const isRollback = path === "rollback.rollback";
  const seen = isRollback || (id && STARTS.has(verb)) ? await lookOrNull() : null;
  if (seen && isRollback) putBack = await orRefuse(() => placeOf(body.rollbackId, seen));
  else if (seen && kind && id) {
    // Dokploy says first whether they may see it at all. Only then something is prepared, with other rights than theirs.
    await readSaved(kind, id);
    await orRefuse(() => ready(kind, id, verb, seen));
  }
  if (kind === "compose" && id && verb === "delete") freed = await freeStack(id);
  if (router === "project" && verb === "remove") await clear(String(body.projectId));

  const answer = await (path === "compose.start" && id ? startStack(id, send) : send()).catch(async (error) => {
    // It is still there, and so are its visitors.
    if (freed) await connectRouter().catch((problem) => warn("could not lead the router back to a stack", problem));
    throw error;
  });
  await putBack?.().catch((error) => warn("could not put an earlier version where the app is now", error));

  if (kind && (verb === "create" || verb === "deployTemplate")) await joinSoon(kind, idIn(`${kind}Id`, answer));
  if (kind === "compose" && (verb === "update" || verb === "import")) await joinSoon("compose", id);
  if (router === "domain") await joinSoon("compose", idIn("composeId", body, answer));
  if (router === "port") await joinSoon("application", idIn("applicationId", body, answer));
  if (kind === "compose" && id && verb === "delete") {
    if (freed) await removeLeftovers(freed).catch((error) => warn("a network of a stack is still there", error));
    removeLater([stackNetworkOf(id)]);
  }
  if (router === "project" && verb === "remove") forgetProject(String(body.projectId));
  if (kind || router === "project") forgetWalls();
  return answer;
};
