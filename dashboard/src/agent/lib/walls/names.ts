/** The networks that walls are made of. Plain words only: the pages use them too. */

/** Dokploy puts everything here unless it is told otherwise. */
export const SHARED_NETWORK = "dokploy-network";

/** Docker calls these networks, too, but nobody can be reached there. */
export const EMPTY_NETWORKS = ["none", "host"];

const WALL = "switchyard-wall-";
const STACK = "switchyard-stack-";

/** An id can end with - or _, which Docker doesn't accept at the end of a name. It then gets a 0 more, and so does one that looks as if it had. */
const fit = (id: string): string => (/[-_]0*$/.test(id) ? `${id}0` : id);
const idIn = (name: string): string => (/[-_]0+$/.test(name) ? name.slice(0, -1) : name);

/** Where the apps of one project meet, and nobody else. */
export const wallOf = (projectId: string): string => `${WALL}${fit(projectId)}`;

/**
 * Where the parts of one stack meet. Two stacks of a project can both have a part
 * called "db", and Docker then asks the network that comes first in the alphabet.
 * This one has to come before the wall, so that each finds its own.
 */
export const stackNetworkOf = (composeId: string): string => `${STACK}${fit(composeId)}`;

/** Of every network that Switchyard makes, also of those where it lives itself. */
export const isOurs = (network: string): boolean => network.startsWith("switchyard-");
export const isWall = (network: string): boolean => network.startsWith(WALL);
export const isStackNetwork = (network: string): boolean => network.startsWith(STACK);

/** Where the apps of a project meet whoever may reach them: before a wall, and behind one. */
export const isMeetingPlace = (network: string): boolean => network === SHARED_NETWORK || isWall(network);

/** The id of the project or stack that a network of ours belongs to. */
export const ownerOf = (network: string): string | null =>
  isWall(network) ? idIn(network.slice(WALL.length)) : isStackNetwork(network) ? idIn(network.slice(STACK.length)) : null;
