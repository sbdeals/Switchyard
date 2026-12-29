/**
 * Tells Dokploy where an app belongs. It is saved with the app, so every new
 * version starts in the right place, also one that a push to its code starts
 * and that never passes through Switchyard.
 */
import "server-only";
import { isDeepStrictEqual } from "node:util";
import { Refusal } from "../core/route";
import { getSettings } from "../core/settings";
import { quietly } from "../dokploy";
import { lacksServiceAddresses } from "../service-routing";
import { SHARED_NETWORK, isMeetingPlace, isWall, ownerOf, stackNetworkOf, wallOf } from "./names";
import { ensureNetwork, importNetwork, listNetworks } from "./networks";
import { readSaved, type Kind, type Saved, type StackNetworks } from "./projects";
import { foreignIn, keepsIn, leadTo, lostIn, oursIn, partsOf } from "./stack";

/** `both`: reachable from both sides, while its project moves. */
export type Mode = "wall" | "both" | "open";

/** Networks that somebody made and chose in Dokploy: an app stays on them, whatever happens to the wall. Ours and those that are gone go. */
const chosenFrom = (rows: Awaited<ReturnType<typeof listNetworks>>) => {
  const theirs = new Set(rows.filter(({ name }) => !ownerOf(name)).map(({ networkId }) => networkId));
  return (ids: readonly string[] | null | undefined) => (ids ?? []).filter((id) => theirs.has(id));
};

/**
 * Docker Swarm leads straight to the copies of a service on this computer (see
 * service-routing.ts). Dokploy then leaves the ports out of what it tells Docker,
 * so they have to be in here, and nobody but the computer itself can open them.
 */
export function endpointOf({ endpointSpecSwarm: now, ports = [] }: Pick<Saved, "endpointSpecSwarm" | "ports">): Saved["endpointSpecSwarm"] {
  if (!lacksServiceAddresses() || (now && now.Mode !== "dnsrr")) return now ?? null;
  const Ports = ports.map(({ publishedPort, targetPort, protocol }) => ({
    Protocol: protocol === "udp" ? "udp" as const : "tcp" as const, TargetPort: targetPort, PublishedPort: publishedPort, PublishMode: "host" as const,
  }));
  return { Mode: "dnsrr", ...(Ports.length ? { Ports } : {}) };
}

/**
 * An image can bring rules for the router along, and with them give its app an
 * address that nobody asked for, or take the one of another app. With this label
 * on the container the router doesn't read them: apps get their addresses from
 * Dokploy, in a file. What the owner wrote there themselves stays.
 */
function labelsOf({ appName, serverId, labelsSwarm }: Saved): Saved["labelsSwarm"] {
  const { heeded } = getSettings("walls");
  const stays = serverId || heeded === null || heeded.includes(appName) || Object.keys(labelsSwarm ?? {}).some((label) => /^traefik\./i.test(label));
  return stays ? labelsSwarm ?? null : { ...labelsSwarm, "traefik.enable": "false" };
}

/** For an app that was there before Switchyard did this: a push to its code can start a new version without asking us. */
export async function settleLabels(id: string): Promise<void> {
  const saved = await readSaved("application", id);
  const labelsSwarm = labelsOf(saved);
  if (!isDeepStrictEqual(labelsSwarm, saved.labelsSwarm ?? null)) await quietly("application.update", { method: "POST", body: { applicationId: id, labelsSwarm } });
}

/**
 * What somebody chose the older way stays as they wrote it, also the names that
 * others know the app by. Only the place where it meets the others changes. If
 * that is all it says, it goes, and with it one more thing that has to be right.
 */
function olderWay(list: Saved["networkSwarm"], mode: Mode, wall: string): Saved["networkSwarm"] {
  const now = list ?? [];
  const meets = now.filter(({ Target = "" }) => isMeetingPlace(Target));
  if (!meets.length || (mode === "open" && !meets.some(({ Target = "" }) => isWall(Target)))) return list;
  const names = [...new Set(meets.flatMap(({ Aliases }) => Aliases ?? []))];
  const to = [...(mode === "wall" ? [] : [SHARED_NETWORK]), ...(mode === "open" ? [] : [wall])];
  if (meets.length === now.length && meets.every(({ DriverOpts }) => !Object.keys(DriverOpts ?? {}).length) && !names.length) return null;
  const at = now.indexOf(meets[0]);
  return [
    ...now.slice(0, at), ...to.map((Target) => ({ ...meets[0], Target, ...(names.length ? { Aliases: names } : {}) })),
    ...now.slice(at).filter((one) => !meets.includes(one)),
  ];
}

/** Where Dokploy puts a new version of an app. */
export function networksFor({ networkSwarm, networkIds, detachDokployNetwork }: Saved, rows: Awaited<ReturnType<typeof listNetworks>>): string[] {
  if (networkSwarm?.length) return networkSwarm.flatMap(({ Target }) => Target ?? []);
  return [...(detachDokployNetwork ? [] : [SHARED_NETWORK]), ...rows.filter(({ networkId }) => networkIds?.includes(networkId)).map(({ name }) => name)];
}

async function settleService(kind: Kind, saved: Saved, mode: Mode): Promise<Partial<Saved>> {
  const wall = wallOf(saved.environment.projectId);
  const change: Partial<Saved> = { networkSwarm: olderWay(saved.networkSwarm, mode, wall) };
  // Open apps can run on older Dokploy versions with no network registry.
  const chosen = mode === "open" && !saved.networkIds?.length ? [] : chosenFrom(await listNetworks())(saved.networkIds);
  if (mode !== "open" || chosen.length !== (saved.networkIds?.length ?? 0)) {
    change.networkIds = [...chosen, ...(mode === "open" ? [] : [await ensureNetwork(wall)])];
    change.detachDokployNetwork = mode === "wall";
  }
  // Dokploy opens the port of a database by itself, unless somebody else writes this down.
  change.endpointSpecSwarm = kind === "application" ? endpointOf(saved)
    : isDeepStrictEqual(saved.endpointSpecSwarm, { Mode: "dnsrr" }) ? null : saved.endpointSpecSwarm ?? null;
  if (kind === "application") change.labelsSwarm = labelsOf(saved);
  return change;
}

/** Everything that has to be known about a stack before it goes anywhere. Says no if its file doesn't go with a wall. */
async function study(id: string, saved: Saved, mode: Mode, fresh: boolean) {
  const before = saved.serviceNetworks ?? [];
  const rows = mode === "open" && !before.length ? [] : await listNetworks();
  const wallName = wallOf(saved.environment.projectId);
  const isRaw = saved.sourceType === "raw";
  const written = await fileOf(id, saved, fresh);
  const file = isRaw ? leadTo(written, mode === "wall" ? wallName : SHARED_NETWORK) : written;
  // Dokploy hands out the file of somebody's code with the networks in it that it was told before.
  const told = isRaw ? [] : rows.filter(({ networkId }) => before.some(({ networkIds }) => networkIds.includes(networkId))).map(({ name }) => name);
  const [foreign] = foreignIn(file, [...told, ...(mode === "open" ? [] : [wallName, stackNetworkOf(id)])]);
  if (foreign) throw new Refusal(`The file of ${saved.name} names the network ${foreign}, which belongs to something else. Take it out of the file, and try again.`);
  const withAddress = (saved.domains ?? []).flatMap(({ serviceName }) => serviceName ?? []);
  // A switch in Dokploy puts a part on the shared network, too. It can't be on for one behind the wall, so there the wall itself tells.
  const isOnWall = ({ networkIds }: StackNetworks) => rows.some(({ networkId, name }) => name === wallName && networkIds.includes(networkId));
  const bySwitch = before.filter((entry) => !withAddress.includes(entry.serviceName) && (entry.attachDokployNetwork || isOnWall(entry))).map(({ serviceName }) => serviceName);
  const parts = mode === "open" ? [] : partsOf(file, withAddress, bySwitch) ?? [];
  const lost = lostIn(file, parts);
  if (lost) throw new Refusal(`The file of ${saved.name} ${lost} Without a wall it works as it is.`);
  const outer = parts.find((part) => part.outer)?.outer;
  const outerId = outer ? await importNetwork(outer) : "";
  if (outerId === null) throw new Refusal(`The file of ${saved.name} names the network ${outer}, which doesn't exist on this computer. Make it first, or take it out of the file, and try again.`);
  return { file, isRaw, before, chosen: chosenFrom(rows), wallName, withAddress, bySwitch, parts, outerId };
}

async function settleStack(id: string, saved: Saved, mode: Mode, fresh: boolean): Promise<Partial<Saved>> {
  // Dokploy gives such a stack a network of its own already, and leads the router to it.
  if (saved.isolatedDeployment) {
    await fileOf(id, saved, fresh);
    return {};
  }
  const { file, isRaw, before, chosen, wallName, withAddress, bySwitch, parts, outerId } = await study(id, saved, mode, fresh);
  const text = isRaw ? { composeFile: file } : {};
  const keep = (entries: StackNetworks[]) => entries.map((entry) => ({ ...entry, networkIds: chosen(entry.networkIds) })).filter(({ networkIds, attachDokployNetwork }) => networkIds.length || attachDokployNetwork);
  if (mode === "open") {
    if (before.every(({ networkIds }) => chosen(networkIds).length === networkIds.length)) return text;
    const byFile = isRaw ? (partsOf(file, withAddress) ?? []).filter(({ wall }) => wall).map(({ name }) => name) : [];
    return { ...text, serviceNetworks: keep(before.map((entry) => ({
      ...entry, detachDokployNetwork: false, attachDokployNetwork: bySwitch.includes(entry.serviceName) && !byFile.includes(entry.serviceName),
    }))) };
  }
  if (!parts.length) return {};
  const wall = await ensureNetwork(wallName);
  const inner = parts.some((part) => part.inner) ? await ensureNetwork(stackNetworkOf(id), keepsIn(file) ? { internal: true } : {}) : "";
  const touched = new Set(parts.map(({ name }) => name));
  const chosenFor = (part: string) => before.filter(({ serviceName }) => serviceName === part).flatMap(({ networkIds }) => chosen(networkIds));
  return {
    serviceNetworks: [
      ...parts.map((part) => ({
        serviceName: part.name,
        networkIds: [...new Set([...chosenFor(part.name), ...(part.outer ? [outerId] : []), ...(part.inner ? [inner] : []), ...(part.wall ? [wall] : [])])],
        detachDokployNetwork: mode === "wall",
        attachDokployNetwork: mode === "both" && bySwitch.includes(part.name),
      })),
      ...keep(before.filter(({ serviceName }) => !touched.has(serviceName))),
    ],
    ...text,
  };
}

/** Says no while nothing has moved yet, if the file of a stack doesn't go with a wall. */
export async function tryWall(id: string): Promise<void> {
  const saved = await readSaved("compose", id);
  if (!saved.isolatedDeployment) await study(id, saved, "wall", false);
}

/** Says no if a part of the stack would be taken for one of Switchyard's. */
async function fileOf(id: string, { name, sourceType, composeFile }: Saved, fresh: boolean): Promise<string> {
  const file = sourceType === "raw" ? composeFile ?? "" : await fileFromCode(id, fresh);
  const [ours] = oursIn(file);
  if (ours) throw new Refusal(`The file of ${name} calls a part ${ours}, which is the name of a part of Switchyard. Choose another one in the file, and try again.`);
  return file;
}

/**
 * The file of a stack whose code is somewhere else. Dokploy has it on its disk since the last deployment;
 * `fresh` gets it again. If that fails, so does the deployment, and its log says why.
 */
async function fileFromCode(id: string, fresh: boolean): Promise<string> {
  try {
    if (fresh) await quietly(`compose.loadServices?composeId=${encodeURIComponent(id)}&type=fetch`);
    return await quietly<string>(`compose.getConvertedCompose?composeId=${encodeURIComponent(id)}`);
  } catch {
    return "";
  }
}

/**
 * Saves what differs. `fresh`: right before a deployment, so the file of a stack
 * has to be the one that will be used.
 */
export async function settle(kind: Kind, id: string, mode: Mode, { saved, fresh = false }: { saved?: Saved; fresh?: boolean } = {}): Promise<void> {
  const now = saved ?? await readSaved(kind, id);
  const wanted = kind === "compose" ? await settleStack(id, now, mode, fresh) : await settleService(kind, now, mode);
  const change = Object.entries(wanted).filter(([key, value]) => !isDeepStrictEqual(plain(now[key as keyof Saved]), plain(value)));
  if (change.length) await quietly(`${kind}.update`, { method: "POST", body: { [`${kind}Id`]: id, ...Object.fromEntries(change) } });
}

/** Nothing, no list and an empty list mean the same to Dokploy, and it writes down more about a stack than it was told. */
const plain = (value: unknown): unknown => Array.isArray(value) ? value.length ? value.map((one) => {
  if (!one || typeof one !== "object" || !("serviceName" in one)) return one;
  const { serviceName, networkIds, detachDokployNetwork = false, attachDokployNetwork = false } = one as unknown as StackNetworks;
  return { serviceName, networkIds, detachDokployNetwork, attachDokployNetwork };
}) : null : value ?? null;
