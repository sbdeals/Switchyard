/**
 * The router stands in the network of every project, or its pages are gone.
 * Docker forgets that when somebody makes the router again, as an update of
 * Switchyard does, so it is checked at every occasion.
 */
import "server-only";
import { connect, disconnect, look, type Look } from "./docker";
import { EMPTY_NETWORKS, SHARED_NETWORK, ownerOf, stackNetworkOf, wallOf } from "./names";

/** The networks that the router needs, apart from the shared one, and those it only stood in for something that is gone. */
export function routesOf({ networks, places, routers }: Look): { needed: string[]; idle: string[] } {
  const needed = new Set(networks.filter(({ name, fit }) => fit && ownerOf(name)).map(({ name }) => name));
  for (const { routed, running, networks: on } of places) {
    // It picks any network of a container that isn't on the shared one, so it has to be on all of them.
    if (routed && running && !on.includes(SHARED_NETWORK)) for (const name of on) if (!EMPTY_NETWORKS.includes(name)) needed.add(name);
  }
  const standing = new Set(routers.flatMap((router) => router.networks));
  // A stack can't take its own network away while the router is still on it.
  const idle = networks.filter(({ name, stack }) => stack && standing.has(name) && !needed.has(name)
    && !places.some((place) => place.running && place.networks.includes(name))).map(({ name }) => name);
  return { needed: [...needed], idle };
}

/** A project that was deleted after we looked. Docker says it in two ways, for two kinds of networks. */
const isGone = (error: unknown) => error instanceof Error && /network \S+ not found/.test(error.message);

/** Everything that these apps of a project are on, or will be, or were made with. */
export const networksOf = ({ places }: Look, projectId: string, apps: readonly { id: string; appName: string }[]): ReadonlySet<string> => new Set([
  wallOf(projectId), ...apps.flatMap(({ id, appName }) => [stackNetworkOf(id), ...places.filter((place) => place.appName === appName).flatMap(({ home, networks }) => [home, ...networks])]),
]);

/**
 * Changes nothing where everything is right. With `mine`, it only fails for what
 * keeps the router from these networks: trouble in one project stops no other one.
 */
export async function connectRouter(seen?: Look, mine?: ReadonlySet<string>): Promise<void> {
  const now = seen ?? await look();
  const { needed, idle } = routesOf(now);
  let failed: unknown;
  // One that it can't join doesn't keep it from the others.
  const goOn = (name: string) => (error: unknown) => { if (mine ? mine.has(name) : !isGone(error)) failed ??= error; };
  for (const { id, networks } of now.routers) {
    for (const name of needed) if (!networks.includes(name)) await connect(name, id).catch(goOn(name));
    for (const name of idle) if (networks.includes(name)) await disconnect(name, id).catch(goOn(name));
  }
  if (failed) throw failed;
}
