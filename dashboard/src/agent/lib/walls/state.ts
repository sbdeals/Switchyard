/** Which projects are behind a wall. Read from what runs, not from what somebody saved: a wall that is only planned holds nobody. */
import "server-only";
import { getSettings } from "../core/settings";
import { withSystemSession } from "../dokploy";
import { look, type Look, type Place } from "./docker";
import { EMPTY_NETWORKS, SHARED_NETWORK, wallOf } from "./names";
import { readProjects, type App, type Project } from "./projects";
import type { Mode } from "./settle";
import type { Door, ProjectWall } from "./types";
import { isClosed } from "./words";

const placesOf = ({ appName, remote }: App, { places }: Look): Place[] => (remote ? [] : places.filter((place) => place.appName === appName));
const isOn = (app: App, seen: Look, network: string) => placesOf(app, seen).some(({ networks }) => networks.includes(network));

/** Each port once. One that others can use as well isn't only for this computer. */
function doorsOf(places: readonly Place[]): Door[] {
  const all = places.flatMap(({ doors }) => doors);
  return [...new Set(all.map(({ port }) => port))].map((port) => ({ port, here: all.every((door) => door.port !== port || door.here) }));
}

/** `others`: the apps in all other projects. `open`: the projects whose wall was taken down. */
export function judge(project: Project, seen: Look, others: readonly App[] = [], open: readonly string[] = []): Omit<ProjectWall, "joins"> {
  const { id, name, apps } = project;
  const wall = wallOf(id);
  const mine = new Set(apps.map(({ appName }) => appName));
  // Also a network that somebody made in Dokploy, if things of others are on it too.
  const strangers = new Set([SHARED_NETWORK, ...seen.places.filter(({ appName }) => !mine.has(appName)).flatMap(({ networks }) => networks)]);
  // A trial version of an app, or what the owner put behind the wall by hand, belongs there.
  for (const nobody of [wall, ...EMPTY_NETWORKS]) strangers.delete(nobody);
  const outside = apps.filter((app) => placesOf(app, seen).some(({ networks }) => networks.some((network) => strangers.has(network))));
  const ridesOnMine = ({ rides }: Place) => apps.some((app) => placesOf(app, seen).some(({ id: one }) => one === rides));
  const freeOf = (place: Place) => place.free ?? (place.rides && !ridesOnMine(place) ? "network" : null);
  const started = apps.some((app) => app.remote || placesOf(app, seen).length);
  const isBehind = ({ networks }: Place) => networks.includes(wall) && !networks.some((network) => strangers.has(network));
  // Its network can be there longer than the wall: some of its apps can't start without it (see docker.ts, "home").
  const stands = seen.networks.some((network) => network.name === wall) && (!open.includes(id) || apps.some((app) => placesOf(app, seen).some(isBehind)));
  const state = !stands ? started ? "open" : "empty"
    : !apps.length ? "empty"
    : !outside.length ? "walled"
    : apps.some((app) => isOn(app, seen, wall)) ? "partly" : "open";
  return {
    id, name, state, apps: apps.length, outside: outside.map((app) => app.name),
    gaps: [
      ...apps.flatMap((app) => {
        const free = app.remote ? "remote" as const : placesOf(app, seen).map(freeOf).find((one) => one !== null);
        return free ? [{ app: app.name, free }] : [];
      }),
      // Somebody took it to another project in Dokploy.
      ...others.filter((app) => isOn(app, seen, wall)).map((app) => ({ app: app.name, free: "guest" as const })),
    ],
    doors: apps.flatMap((app) => doorsOf(placesOf(app, seen)).map((door) => ({ app: app.name, id: app.id, ...door }))),
  };
}

/**
 * Where a new version of an app starts. A project that already runs in the open
 * stays there until somebody moves it, so that nothing loses what it talks to.
 */
export function modeFor(project: Project, id: string, seen: Look, { newProjects, open }: { newProjects: boolean; open: readonly string[] }): Mode {
  if (open.includes(project.id)) return "open";
  const wall = wallOf(project.id);
  if (!seen.networks.some(({ name }) => name === wall)) {
    return newProjects && !project.apps.some((app) => isOn(app, seen, SHARED_NETWORK)) ? "wall" : "open";
  }
  const self = project.apps.find((app) => app.id === id);
  const runs = self !== undefined && placesOf(self, seen).length > 0;
  if (runs && !isOn(self, seen, SHARED_NETWORK)) return "wall";
  const others = project.apps.filter((app) => app.id !== id);
  // Left over from a move that didn't get to its end: it has to reach both sides.
  const left = others.some((app) => isOn(app, seen, SHARED_NETWORK) && !isOn(app, seen, wall));
  const inside = others.some((app) => isOn(app, seen, wall) && !isOn(app, seen, SHARED_NETWORK));
  return left && (runs || !inside) ? "both" : "wall";
}

export const readWalls = (): Promise<ProjectWall[]> => withSystemSession(async () => {
  const [projects, seen] = await Promise.all([readProjects(), look()]);
  const others = ({ id }: Project) => projects.filter((one) => one.id !== id).flatMap(({ apps }) => apps);
  const settings = getSettings("walls");
  return projects.map((project) => ({ ...judge(project, seen, others(project), settings.open), joins: modeFor(project, "", seen, settings) === "wall" }))
    .sort((a, b) => a.name.localeCompare(b.name));
});

const g = globalThis as unknown as { __switchyardWalls?: { at: number; walls: Promise<ProjectWall[]> } };
const FRESH_MS = 60_000;

/** For what is asked often: the answer can be a minute old. Empty when nobody knows, so that nobody is told of a wall that may not be there. */
function recentWalls(): Promise<ProjectWall[]> {
  if (!g.__switchyardWalls || Date.now() - g.__switchyardWalls.at > FRESH_MS) {
    g.__switchyardWalls = { at: Date.now(), walls: readWalls().catch(() => []) };
  }
  return g.__switchyardWalls.walls;
}

/** Of every app. */
export const openDoors = async (): Promise<ProjectWall["doors"]> => (await recentWalls()).flatMap(({ doors }) => doors);

/** The ones that lead to this app right now, by its private name. */
export const doorsTo = async (appName: string): Promise<Door[]> => doorsOf((await look()).places.filter((place) => place.appName === appName));

/** After a change: the next question gets a new answer. */
export function forgetWalls(): void {
  g.__switchyardWalls = undefined;
}

/** The ids of the projects that nothing from another project gets into. */
export const walledProjects = async (): Promise<string[]> => (await recentWalls()).filter(isClosed).map(({ id }) => id);

/**
 * Whether a wall keeps the apps of other projects away from it. Without an
 * `app`, it is about one that is still to be made, and without a project as well.
 */
export async function isInside(projectId?: string, app?: string): Promise<boolean> {
  if (!projectId) return getSettings("walls").newProjects;
  const wall = (await recentWalls()).find(({ id }) => id === projectId);
  return wall !== undefined && (app ? wall.state !== "open" && !wall.outside.includes(app) : wall.joins);
}

/** Who reaches something without an address: "only … can reach it". */
export const whoReaches = async (projectId?: string, app?: string): Promise<string> =>
  ((await isInside(projectId, app)) ? "other apps of the same project" : "other apps");
