/**
 * Reads from the file of a stack which of its parts are where all projects meet,
 * and which only meet each other. Dokploy's names for the same things differ a
 * lot, so everything that depends on the text of a file is here.
 */
import { load } from "js-yaml";
import { SHARED_NETWORK, isMeetingPlace, isOurs, isStackNetwork, isWall } from "./names";
import { namesOf } from "./words";

export interface Part {
  /** Its name in the file. */
  name: string;
  /** Other apps and the router reach it: it belongs behind the wall. */
  wall: boolean;
  /** The other parts of the stack reach it. */
  inner: boolean;
  /** Somebody made this network, and the file says that it is the stack's own one. The part would lose it with that. */
  outer?: string;
}

type Network = { name?: unknown; external?: unknown; internal?: unknown } | null;
interface File {
  services: Record<string, { networks?: unknown; network_mode?: unknown; container_name?: unknown; hostname?: unknown } | null>;
  networks?: Record<string, Network> | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function read(text: string): File | null {
  try {
    const file = load(text);
    return isRecord(file) && isRecord(file.services) ? file as unknown as File : null;
  } catch {
    return null;
  }
}

/** What a network of the file is called outside of it. Null: it belongs to this stack alone. */
function outsideName(key: string, network: Network | undefined): string | null {
  const external = network?.external;
  const name = network?.name ?? (isRecord(external) ? external.name : undefined);
  return typeof name === "string" ? name : external ? key : null;
}

/** The file's word for the network that a stack has by itself. Without `networks`, a part is on it. */
const OWN = "default";
const networksOf = (networks: unknown): string[] =>
  Array.isArray(networks) ? networks.map(String) : isRecord(networks) ? Object.keys(networks) : [OWN];

/**
 * The parts that need something else when the stack goes behind a wall. Dokploy
 * puts each part with an address on the shared network and on the stack's own
 * one, and the `attached` ones on the shared one alone. An empty list: this stack
 * keeps to itself. Null: the file can't be read.
 */
export function partsOf(text: string, withAddress: readonly string[], attached: readonly string[] = []): Part[] | null {
  const file = read(text);
  if (!file) return null;
  const own = file.networks?.[OWN];
  const theirs = own?.external ? outsideName(OWN, own) : null;
  const outer = theirs !== null && !isMeetingPlace(theirs) ? theirs : undefined;
  const parts = Object.entries(file.services).filter(([, part]) => !part?.network_mode).map(([name, part]) => {
    const keys = networksOf(part?.networks);
    const outside = keys.map((key) => outsideName(key, file.networks?.[key]) ?? "");
    const wall = withAddress.includes(name) || attached.includes(name) || outside.some(isMeetingPlace) || keys.includes(SHARED_NETWORK);
    const onOwn = withAddress.includes(name) || keys.includes(OWN);
    return { name, wall, inner: !outer && onOwn || outside.some(isStackNetwork), ...(outer && wall && onOwn ? { outer } : {}) };
  });
  if (!parts.some(({ wall }) => wall)) return [];
  const several = parts.filter(({ inner }) => inner).length > 1;
  return parts.map((part) => ({ ...part, inner: part.inner && several })).filter(({ wall, inner }) => wall || inner);
}

/** Its own network leads nowhere else, so the parts that have no other one can't reach the internet. */
export const keepsIn = (text: string): boolean => read(text)?.networks?.[OWN]?.internal === true;

/**
 * Dokploy takes these parts off the shared network and the stack's own one, and
 * with that goes what the file says about them there. What it is, or null.
 */
export function lostIn(text: string, parts: readonly Part[]): string | null {
  const services = read(text)?.services ?? {};
  const fieldsOf = (value: unknown) => (isRecord(value) ? value : {});
  for (const { name } of parts) for (const network of [OWN, SHARED_NETWORK]) {
    const { aliases, ipv4_address: address, ipv6_address: other } = fieldsOf(fieldsOf(services[name]?.networks)[network]);
    const names = Array.isArray(aliases) ? aliases.map(String).filter((alias) => alias !== name) : [];
    if (names.length) return `says that ${name} is also called ${namesOf(names)}, and a wall would take ${names.length > 1 ? "these names" : "that name"} away. Call the part itself that, and try again.`;
    if (address ?? other) return `gives ${name} the address ${address ?? other}, and behind a wall it would get another one. Take the address out of the file, and try again.`;
  }
  return null;
}

/** Networks of Switchyard that the file names although they aren't the stack's own: it would stand behind the wall of others. */
export function foreignIn(text: string, own: readonly string[]): string[] {
  const names = Object.entries(read(text)?.networks ?? {}).map(([key, network]) => outsideName(key, network) ?? "");
  return names.filter((name) => isOurs(name) && !own.includes(name));
}

/** Docker leads others to a part by each of these names, and doesn't care about small and capital letters. */
const SWITCHYARDS = /^(tasks\.)?(dokploy(-postgres|-redis|-traefik)?|switchyard(-.*)?)$/i;

/** Names of Switchyard's own parts that the file gives to one of its own. That one would get half of what is meant for them, also the key to everything. */
export function oursIn(text: string): string[] {
  return Object.entries(read(text)?.services ?? {}).flatMap(([name, part]) => {
    const aliases = isRecord(part?.networks) ? Object.values(part.networks).flatMap((network) => (isRecord(network) && Array.isArray(network.aliases) ? network.aliases : [])) : [];
    return [name, part?.container_name, part?.hostname, ...aliases].map(String).filter((one) => SWITCHYARDS.test(one));
  });
}

/**
 * Dokploy takes a part off the shared network only where the file calls it by
 * that very name. Under another name the file itself has to lead somewhere else.
 */
export function leadTo(text: string, network: string): string {
  const networks = read(text)?.networks;
  const other = Object.entries(networks ?? {}).some(([key, value]) => {
    const name = outsideName(key, value);
    return name !== null && name !== key && isMeetingPlace(name) && name !== network;
  });
  if (!other) return text;
  // Only this one word changes: the rest of the file is somebody's own work.
  const start = text.search(/^networks\s*:/m);
  const length = text.slice(start).search(/\n(?=[^\s#])/);
  const end = length < 0 ? text.length : start + length;
  const block = text.slice(start, end).replace(/(\bname\s*:\s*)(["']?)(?:dokploy-network|switchyard-wall-[\w-]+)\2(?=[\s,}]|$)/g, `$1${network}`);
  return text.slice(0, start) + block + text.slice(end);
}

/**
 * For a copy of a stack. Where the original is on a network of ours, the copy
 * says what its file would say without walls, and gets networks of its own.
 */
export function forgetOurNetworks(file: Record<string, unknown>): void {
  const networks = isRecord(file.networks) ? file.networks : {};
  const plain = (key: string): string => {
    const name = outsideName(key, networks[key] as Network | undefined) ?? "";
    return isStackNetwork(name) ? OWN : isWall(name) ? SHARED_NETWORK : key;
  };
  for (const part of Object.values(isRecord(file.services) ? file.services : {})) {
    if (!isRecord(part)) continue;
    if (Array.isArray(part.networks)) part.networks = [...new Set(part.networks.map((key) => plain(String(key))))];
    else if (isRecord(part.networks)) part.networks = Object.fromEntries(Object.entries(part.networks).map(([key, value]) => [plain(key), value]));
  }
  for (const key of Object.keys(networks)) {
    const other = plain(key);
    if (other === key) continue;
    delete networks[key];
    if (other === SHARED_NETWORK) networks[SHARED_NETWORK] = { external: true };
  }
}
