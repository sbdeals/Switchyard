/** The networks of walls in Dokploy's list. Dokploy has ids of its own for them, and doesn't notice when Docker loses one. */
import "server-only";
import { Refusal } from "../core/route";
import { getSettings } from "../core/settings";
import { quietly } from "../dokploy";
import { connect, disconnect, dockerNetworks, look, type Look, type Place } from "./docker";
import { isWall, ownerOf } from "./names";
import { readProjects, readSaved } from "./projects";
import { connectRouter } from "./router";

interface Row { networkId: string; name: string; serverId?: string | null }

/** Old Dokploy releases have no network API. An unavailable API isn't an empty network list. */
export async function availableNetworks(): Promise<Row[] | null> {
  try {
    return (await quietly<Row[]>("network.all")).filter(({ serverId }) => !serverId);
  } catch (error) {
    if ((error as { status?: number } | null)?.status === 404) return null;
    throw error;
  }
}

export async function listNetworks(): Promise<Row[]> {
  const rows = await availableNetworks();
  if (!rows) throw new Refusal("This version of Dokploy can't manage project networks. Update Dokploy to use Walls.", 409);
  return rows;
}

const g = globalThis as unknown as { __switchyardWallNetworks?: Promise<unknown> };

/** One after the other: two apps that are made at the same moment want the same network. */
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const mine = (g.__switchyardWallNetworks ?? Promise.resolve()).then(work);
  g.__switchyardWallNetworks = mine.catch(() => {});
  return mine;
}

const find = async (name: string) => (await listNetworks()).find((row) => row.name === name)?.networkId;
const importOne = (name: string) => quietly("network.import", { method: "POST", body: { names: [name] } });

/** Dokploy's id of a network that somebody else made, and that it may not know yet. Null: Docker doesn't have it either. */
export const importNetwork = (name: string): Promise<string | null> => inTurn(async () => {
  const id = await find(name);
  if (id) return id;
  if (!(await dockerNetworks()).some((network) => network.name === name)) return null;
  await importOne(name);
  return await find(name) ?? null;
});

/** Makes sure that both Dokploy and Docker have it, and answers with Dokploy's id. */
export function ensureNetwork(name: string, more: { internal?: true } = {}): Promise<string> {
  return inTurn(async () => {
    const there = (await dockerNetworks()).find((network) => network.name === name);
    if (there && !there.fit) throw new Error(`Docker has a network ${name} that apps can't be put on.`);
    let id = await find(name);
    if (id && !there) await quietly("network.recreate", { method: "POST", body: { networkId: id } });
    if (!id && there) await importOne(name);
    if (!id && !there) await quietly("network.create", { method: "POST", body: { name, driver: "overlay", attachable: true, ...more } });
    id ??= await find(name);
    if (!id) throw new Error(`Dokploy didn't make the network ${name}.`);
    return id;
  });
}

/**
 * What is stopped starts again only on the networks that it was made with, and
 * Docker knows those by their numbers. Ours are made anew if they are gone, the
 * router holds them (see docker.ts, "home"), and whoever asks for an old number
 * gets the new one. `mine`: as for the router.
 */
export async function makeReady(isMeant: (place: Place) => boolean, seen?: Look, mine?: ReadonlySet<string>): Promise<void> {
  const stopped = ({ places }: Look) => places.filter((place) => !place.running && isMeant(place));
  const isThere = (name: string, { networks }: Look) => networks.some((network) => network.name === name);
  let now = seen ?? await look();
  const gone = new Set(stopped(now).flatMap(({ home, lost }) => [home, ...lost]).filter((name) => ownerOf(name) && !isThere(name, now)));
  for (const name of gone) await ensureNetwork(name);
  if (gone.size) now = await look();
  await connectRouter(now, mine);
  for (const { id, part, lost } of stopped(now)) {
    for (const name of lost.filter((network) => isThere(network, now))) {
      await disconnect(name, id);
      await connect(name, id, part ? [part] : []);
    }
  }
}

/** Also by something that is stopped, or that has left it since: without this network it never starts again. */
const isAskedFor = (name: string, places: readonly Place[]): boolean => places.some(({ home, networks }) => home === name || networks.includes(name));

const TRIES = 15;
const PAUSE_MS = 2_000;

/** The ones that something still asks for stay. Docker counts what has just ended as being in use for some seconds. */
export async function removeNetworks(names: readonly string[]): Promise<void> {
  if (!names.length) return;
  const { places, routers } = await look();
  const free = names.filter((name) => !isAskedFor(name, places));
  for (const name of free) {
    for (const router of routers) if (router.networks.includes(name)) await disconnect(name, router.id);
  }
  const rows = (await listNetworks()).filter((row) => free.includes(row.name));
  for (const { networkId } of rows) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await quietly("network.remove", { method: "POST", body: { networkId } });
        break;
      } catch (error) {
        if (attempt >= TRIES) throw error;
        await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
      }
    }
  }
}

/** Walls of projects that are gone or whose wall is down, and the networks of stacks that are gone or don't use theirs any more. */
export async function idleNetworks(): Promise<string[]> {
  // In this order: a project that is made right now is in the second list if its network is in the first.
  const rows = (await availableNetworks())?.filter(({ name }) => ownerOf(name)) ?? [];
  if (!rows.length) return [];
  const [projects, { places }] = await Promise.all([readProjects(), look()]);
  const stacks = new Set(projects.flatMap(({ apps }) => apps).filter(({ kind }) => kind === "compose").map(({ id }) => id));
  const { open } = getSettings("walls");
  const isUsed = async ({ name, networkId }: Row): Promise<boolean> => {
    if (isAskedFor(name, places)) return true;
    const owner = ownerOf(name) ?? "";
    if (isWall(name)) return projects.some(({ id }) => id === owner) && !open.includes(owner);
    return stacks.has(owner) && ((await readSaved("compose", owner)).serviceNetworks ?? []).some(({ networkIds }) => networkIds.includes(networkId));
  };
  const used = await Promise.all(rows.map(isUsed));
  return rows.filter((_, index) => !used[index]).map(({ name }) => name);
}
