/** What walls have to know from Docker, and the few things they change there. */
import "server-only";
import { createInterface } from "node:readline";
import Docker from "dockerode";
import { beingPutBack } from "../backup/hold";
import { isHeld } from "../backup/wake";
import { runOnce } from "../containers";
import { ROUTERS, listContainers, routerIn, trueLabels } from "../labels";
import { detour } from "./detour";
import { isMeetingPlace } from "./names";
import type { Door } from "./types";

const docker = new Docker({ socketPath: process.env.DOCKER_SOCKET ?? "/var/run/docker.sock" });

const isGone = (error: unknown) => (error as { statusCode?: number } | null)?.statusCode === 404;
const says = (error: unknown, words: RegExp) => error instanceof Error && words.test(error.message);

export interface Net {
  id: string;
  name: string;
  /** Services and single containers can both be on it. Docker accepts others for a service too, and then nothing works. */
  fit: boolean;
  /** The stack that made it for itself. */
  stack: string | null;
}

/** Something that runs or stands ready on this computer: a service, one part of a stack, or a single container. */
export interface Place {
  /** The private name of the app it belongs to. */
  appName: string;
  /** Its name in the file of the stack. */
  part: string | null;
  kind: "service" | "container";
  /** Of the service or the container. */
  id: string;
  networks: string[];
  /**
   * The network that its container was made with. Docker starts it only as long as
   * it knows that one, also after the container has left it. Empty for a service.
   */
  home: string;
  /** The ones it still asks for under an id that is gone. It can't start with them. */
  lost: string[];
  running: boolean;
  /** An update ends the old copy before the new one starts, so for a moment nothing answers. */
  pauses: boolean;
  /** One can be there twice, for each kind of address. */
  doors: Door[];
  /** Why no wall can hold it: it uses the computer's own network, or it may tell Docker what to do. */
  free: "network" | "docker" | null;
  /** It has no network of its own and uses the one of this container. */
  rides: string | null;
  /** The router serves a page of it, and finds out by itself where. */
  routed: boolean;
}

export interface Look {
  networks: Net[];
  places: Place[];
  /** Not a place: it stands in many networks at once, and nobody is let through it. */
  routers: { id: string; networks: string[] }[];
}

const SOCKET = ["", "/run", "/var", "/var/run", "/run/docker.sock", "/var/run/docker.sock"];
const leadsToDocker = (sources: (string | undefined)[]) => sources.some((source) => source?.startsWith("/") && SOCKET.includes(source.replace(/\/+$/, "")));

/** With the computer's own network it needs none. */
const doorsOf = (network: string | undefined, ports: { port?: number; ip?: string }[]): Door[] => [
  ...(network === "host" ? [{ port: null, here: false }] : []), ...ports.flatMap(({ port, ip = "" }) => (port ? [{ port, here: /^(127\.|::1$)/.test(ip) }] : [])),
];

/** Never changes for a container, and isn't in Docker's list. */
const privileged = new Map<string, Promise<boolean>>();
const isPrivileged = (id: string): Promise<boolean> => {
  const known = privileged.get(id) ?? docker.getContainer(id).inspect().then(({ HostConfig }) => HostConfig.Privileged === true);
  privileged.set(id, known);
  // It ended since the list was made.
  return known.catch(() => { privileged.delete(id); return false; });
};

export async function dockerNetworks(): Promise<Net[]> {
  return (await docker.listNetworks()).map(({ Id, Name, Driver, Scope, Attachable, Labels }) => ({
    id: Id, name: Name, fit: Driver === "overlay" && Scope === "swarm" && Attachable === true, stack: Labels?.["com.docker.compose.project"] ?? null,
  }));
}

/** One look at everything, so that decisions rest on what is there and not on what somebody saved. */
export async function look(): Promise<Look> {
  const [networks, services, containers] = await Promise.all([dockerNetworks(), docker.listServices({ status: true }), listContainers(docker, { all: true })]);
  const nameOf = new Map(networks.map(({ id, name }) => [id, name]));
  const places: Place[] = services.filter(({ Spec }) => !ROUTERS.includes(Spec?.Name ?? "")).map(({ ID, Spec, Endpoint, ServiceStatus }) => {
    const task = Spec?.TaskTemplate as Docker.ContainerTaskSpec | undefined;
    const stack = Spec?.Labels?.["com.docker.stack.namespace"];
    const name = Spec?.Name ?? "";
    const on = (task?.Networks ?? Spec?.Networks ?? []).map(({ Target = "" }) => nameOf.get(Target) ?? Target);
    return {
      appName: stack ?? name, part: stack ? name.slice(stack.length + 1) : null, kind: "service", id: ID, networks: on, home: "", lost: [],
      running: (ServiceStatus?.RunningTasks ?? 0) > 0, pauses: Spec?.UpdateConfig?.Order !== "start-first",
      doors: doorsOf(on.find((name) => name === "host"), (Endpoint?.Ports ?? []).map(({ PublishedPort }) => ({ port: PublishedPort }))),
      free: on.includes("host") ? "network" : leadsToDocker((task?.ContainerSpec?.Mounts ?? []).map(({ Source }) => Source)) ? "docker" : null,
      rides: null, routed: false,
    };
  });
  const routers: Look["routers"] = [];
  await Promise.all(containers.map(async (container) => {
    const { Id, Names, Labels, State, HostConfig, NetworkSettings, Mounts, Ports } = container;
    const name = Names[0]?.replace(/^\//, "") ?? "";
    const service = Labels["com.docker.swarm.service.name"];
    const on = Object.keys(NetworkSettings?.Networks ?? {});
    const router = routerIn(container);
    if (router && State === "running") routers.push({ id: Id, networks: on });
    if (router || service) return;
    const stack = Labels["com.docker.compose.project"];
    const mode = HostConfig?.NetworkMode ?? "";
    places.push({
      appName: stack ?? name, part: Labels["com.docker.compose.service"] ?? null, kind: "container", id: Id, networks: on, home: nameOf.get(mode) ?? mode,
      lost: on.filter((network) => { const id = NetworkSettings.Networks[network].NetworkID; return id && !nameOf.has(id); }),
      running: State === "running", pauses: false,
      doors: doorsOf(mode, Ports.map(({ PublicPort, IP }) => ({ port: PublicPort, ip: IP }))),
      free: mode === "host" ? "network" : leadsToDocker(Mounts.map(({ Source }) => Source)) || (stack && await isPrivileged(Id)) ? "docker" : null,
      rides: containers.find((one) => HostConfig?.NetworkMode === `container:${one.Id}`)?.Id ?? null, routed: isFollowed(Labels),
    });
  }));
  return { networks, places, routers };
}

type Labels = Record<string, string>;
/** The router takes 1 and t for true as well, and where a label is there in several spellings, the last in the alphabet. */
const isFollowed = (labels: Labels): boolean => {
  const spelling = Object.keys(labels).filter((label) => /^traefik\.enable$/i.test(label)).sort().at(-1);
  return spelling !== undefined && /^(1|t|true)$/i.test(labels[spelling]);
};

/** A container whose labels the router follows. */
export interface Followed {
  id: string; appName: string; part: string | null; kind: Place["kind"]; labels: Labels;
  /** What its image says. Docker gives each container the labels of its image, too. */
  image: Labels;
}

export async function followed(): Promise<Followed[]> {
  const list = (await listContainers(docker, { all: true })).filter(({ Labels }) => isFollowed(Labels));
  return Promise.all(list.map(async ({ Id, Names, Labels, ImageID }) => {
    const service = Labels["com.docker.swarm.service.name"];
    const image = await docker.getImage(ImageID).inspect().then(({ Config }) => Config.Labels ?? {}, (error) => { if (isGone(error)) return {}; throw error; });
    return {
      id: Id, appName: service ?? Labels["com.docker.compose.project"] ?? Names[0]?.slice(1) ?? "", part: Labels["com.docker.compose.service"] ?? null,
      kind: service ? "service" : "container", labels: Labels, image,
    };
  }));
}

export async function removeContainer(id: string): Promise<void> {
  await docker.getContainer(id).remove({ force: true }).catch((error) => { if (!isGone(error)) throw error; });
}

/** Also when it is already there: somebody else was faster. */
export async function connect(network: string, container: string, names: string[] = []): Promise<void> {
  await docker.getNetwork(network).connect({ Container: container, EndpointConfig: { Aliases: names } })
    .catch((error) => { if (!says(error, /already (exists in|attached to) network/)) throw error; });
}

/** Also when it wasn't on it, or one of the two is gone. */
export async function disconnect(network: string, container: string): Promise<void> {
  await docker.getNetwork(network).disconnect({ Container: container, Force: true })
    .catch((error) => { if (!isGone(error) && !says(error, /is not connected/)) throw error; });
}

/** For a network that a stack left behind. */
export async function removeNetwork(id: string): Promise<void> {
  await docker.getNetwork(id).remove().catch((error) => { if (!isGone(error)) throw error; });
}

/** Why Docker didn't start something: it doesn't know the network, neither by its name nor by its number. */
export const MISSES_NETWORK = /network \S+ not found/;

/** What Docker said when a part of this stack was to start, and it doesn't run since. */
export async function whatFailed(stack: string): Promise<string | null> {
  const off = await listContainers(docker, { all: true, filters: { label: [`com.docker.compose.project=${stack}`], status: ["created", "exited"] } });
  const errors = await Promise.all(off.map(async ({ Id }) => (await docker.getContainer(Id).inspect()).State.Error));
  return errors.find(Boolean) ?? null;
}

/** An app that started before all of its files are back would write into what is only half there. */
async function isBeingPutBack(id: string, appName: string): Promise<boolean> {
  const held = beingPutBack();
  return (held !== null && (!held.length || held.includes(appName))) || isHeld(id);
}

/**
 * When the computer starts, Docker tries each container only once, also when the
 * networks between services aren't ready yet, and then gives up on it. What
 * should always run gets another try here. The router comes first: no page opens
 * without it, and some of the others can only start while it holds their network.
 * `makeReady` gets the others before they start.
 */
export async function startAgain(makeReady: (ids: string[]) => Promise<void>): Promise<void> {
  const [ended, known] = await Promise.all([listContainers(docker, { all: true, filters: { status: ["exited"] } }), dockerNetworks()]);
  const others: string[] = [];
  let failed: unknown;
  // One that can't start doesn't keep the others waiting.
  const attempt = async (work: () => Promise<void>) => { try { await work(); } catch (error) { failed ??= error; } };
  for (const { Id, Labels } of ended) {
    // Docker Swarm doesn't give up on its own.
    if (Labels["com.docker.swarm.service.name"]) continue;
    await attempt(async () => {
      const { Name, State, HostConfig, NetworkSettings } = await docker.getContainer(Id).inspect();
      if (!MISSES_NETWORK.test(State.Error) || ["", "no"].includes(HostConfig.RestartPolicy?.Name ?? "")) return;
      if (await isBeingPutBack(Id, Labels["com.docker.compose.project"] ?? Name.slice(1))) return;
      if (!ROUTERS.includes(Name.slice(1))) { others.push(Id); return; }
      for (const [name, { NetworkID }] of Object.entries(NetworkSettings.Networks)) {
        // The wall of a project that is gone by now would hold it for ever.
        if (!known.some(({ id }) => id === NetworkID)) await disconnect(name, Id);
      }
      await docker.getContainer(Id).start();
    });
  }
  if (others.length) await attempt(() => makeReady(others));
  for (const id of others) await attempt(() => docker.getContainer(id).start());
  if (failed) throw failed;
}

/** The new copy didn't start, so Docker kept the old one. */
export class DidNotStart extends Error {}

const POLL_MS = 1_000;
/** Some apps need minutes until they say that they are well. */
const PATIENCE_MS = 10 * 60_000;
/** Docker ends whatever doesn't end by itself. An app can ask for more time than usual. */
const ENDING_MS = 2 * 60_000;

/** What Docker is told about a service. Its own types leave out where the networks belong today. */
type Spec = Docker.ServiceSpec & { TaskTemplate: { Networks?: On[] } };
/** `Aliases`: what else others call it there. */
interface On { Target?: string; Aliases?: string[] }

const networksOf = ({ TaskTemplate, Networks }: Spec): On[] => TaskTemplate.Networks ?? Networks ?? [];

async function on(networks: readonly string[]): Promise<(spec: Spec) => Spec> {
  const known = await dockerNetworks();
  const targets = networks.map((name) => {
    const target = known.find((network) => network.name === name || network.id === name)?.id;
    if (!target) throw new Error(`There is no network ${name}.`);
    return target;
  });
  const meets = (target = "") => known.some(({ id, name }) => id === target && isMeetingPlace(name));
  return (spec) => {
    const now = networksOf(spec);
    // Whoever knew it by such a name goes on looking for it by that.
    const Aliases = [...new Set(now.filter(({ Target }) => meets(Target)).flatMap((one) => one.Aliases ?? []))];
    const made = (Target: string): On => ({ Target, ...(Aliases.length && meets(Target) ? { Aliases } : {}) });
    return { ...spec, Networks: undefined, TaskTemplate: { ...spec.TaskTemplate, Networks: targets.map((target) => now.find(({ Target }) => Target === target) ?? made(target)) } };
  };
}

/** Docker counts the changes of a service, its own too, and refuses one that starts from an older count. */
export async function change(id: string, to: (spec: Spec) => Spec): Promise<void> {
  const service = docker.getService(id);
  for (let tries = 1; ; tries++) {
    const { Version, Spec } = await service.inspect();
    try {
      // Without _query and _body, dockerode also puts the app's variables into the address.
      return void await service.update({ _query: { version: Version.Index }, _body: to(Spec) });
    } catch (error) {
      if (tries === 5 || !says(error, /out of sequence/)) throw error;
    }
  }
}

/**
 * Puts a service on other networks, with the version that runs now. Docker
 * starts a new copy and answers when it runs. Not through Dokploy: that would
 * build the app again, or get a newer version of it.
 */
export async function switchService(id: string, networks: readonly string[], { signal }: { signal?: AbortSignal } = {}): Promise<void> {
  const [{ Spec }, move] = await Promise.all([docker.getService(id).inspect(), on(networks)]);
  const [now, then] = [networksOf(Spec), networksOf(move(Spec))];
  if (then.length === now.length && then.every((one) => now.includes(one))) return;
  const running = await copies(id) > 0;
  signal?.throwIfAborted();
  // One that doesn't run can't fail either: going back would only undo this.
  await change(id, (spec) => ({ ...move(spec), ...(running ? {} : { UpdateConfig: { ...spec.UpdateConfig!, FailureAction: "continue" } }) }));
  if (running) await arrived(id, signal);
}

/**
 * For a service that goes on without an address of its own. Until its last copy
 * with one has ended, no other may start: otherwise Docker names the old address
 * for ever, also when the service is long gone, and visitors knock there in vain.
 */
export async function giveUpAddress(id: string, endpoint: Docker.EndpointSpec): Promise<void> {
  const { Endpoint, Spec } = await docker.getService(id).inspect() as Docker.Service & { Endpoint?: Docker.Endpoint; Spec: Spec };
  if (!Endpoint?.VirtualIPs?.length || !Spec.Mode?.Replicated) return;
  const { Replicas = 1 } = Spec.Mode.Replicated;
  const go = (copies: number, more: Partial<Spec> = {}) => change(id, (spec) => ({ ...spec, ...more, Mode: { Replicated: { Replicas: copies } } }));
  try {
    if (Replicas) await go(0);
    for (const since = Date.now(); Replicas && Date.now() - since < ENDING_MS; await new Promise((resolve) => setTimeout(resolve, POLL_MS))) {
      if (!(await listContainers(docker, { filters: { label: [`com.docker.swarm.service.id=${id}`] } })).length) break;
    }
  } finally {
    await go(Replicas, { EndpointSpec: endpoint });
  }
}

/**
 * For a service that somebody else gives another version, together with the
 * networks, ports and storage of an earlier time. Call this before, and the
 * answer right after. If the version doesn't start, Docker goes back to the last
 * thing it was told, and that has to be what ran before.
 */
export async function keepPlace(id: string, networks: readonly string[], endpoint?: Docker.EndpointSpec): Promise<() => Promise<void>> {
  const service = docker.getService(id);
  const [{ Spec: before }, move] = await Promise.all([service.inspect(), on(networks)]);
  return async () => {
    const { Spec: version } = await service.inspect();
    await change(id, () => before);
    await change(id, () => ({ ...withStorageOf(before, move(version)), ...(endpoint ? { EndpointSpec: endpoint } : {}) }));
  };
}

/** Without the storage that it was given since, an earlier version would find nothing there, and forget what it saves. */
function withStorageOf(now: Spec, version: Spec): Spec {
  const mountsOf = ({ TaskTemplate }: Spec) => (TaskTemplate as Docker.ContainerTaskSpec).ContainerSpec?.Mounts ?? [];
  const its = mountsOf(version);
  // Files that Dokploy writes for a version belong to that version.
  const since = mountsOf(now).filter(({ Source, Target }) => !Source?.includes(`/${now.Name}/files/`) && !its.some((one) => one.Target === Target));
  if (!since.length) return version;
  const task = version.TaskTemplate as Docker.ContainerTaskSpec;
  return { ...version, TaskTemplate: { ...task, ContainerSpec: { ...task.ContainerSpec, Mounts: [...its, ...since] } } };
}

/** Waits until Docker has carried out the last change of a service: the new copies run, and the old ones are gone. */
export async function arrived(id: string, signal?: AbortSignal): Promise<void> {
  for (const since = Date.now(); ; await new Promise((resolve) => setTimeout(resolve, POLL_MS))) {
    signal?.throwIfAborted();
    const { Spec, UpdateStatus } = await docker.getService(id).inspect();
    const state = String(UpdateStatus?.State);
    if (state === "completed") return;
    // Docker went back to the old copy, which needs a moment to start, too.
    const back = state === "rollback_completed" && await copies(id) > 0;
    if (back || ["paused", "rollback_paused"].includes(state) || Date.now() - since > PATIENCE_MS) throw new DidNotStart(Spec.Name);
  }
}

async function copies(id: string): Promise<number> {
  const tasks = await docker.listTasks({ filters: { service: [id], "desired-state": ["running"] } }) as { Status?: { State?: string } }[];
  return tasks.filter(({ Status }) => Status?.State === "running").length;
}

/**
 * The router looks up addresses only when some container starts or ends. Until
 * then it sends visitors to the old one, also after a change of networks. So
 * before parts of a stack leave a network, a stand-in leads their visitors over
 * another one. The answer ends it, and with that the router looks again.
 */
export async function leadVisitors(parts: readonly string[], network: string): Promise<() => Promise<void>> {
  const [found, ...seen] = await Promise.all([
    listContainers(docker, { filters: { name: ROUTERS.map((name) => `^/${name}`) } }), ...parts.map((id) => docker.getContainer(id).inspect()),
  ]);
  const labels = seen.flatMap(({ Config, NetworkSettings }) => {
    const address = NetworkSettings.Networks[network]?.IPAddress;
    return address ? [detour(Config.Labels, address)] : [];
  });
  const router = found.find(routerIn);
  if (!router || !labels.length) return async () => {};
  return runOnce(router.Image, ["sleep", "300"], Object.assign({}, ...labels));
}

/** Tells when the router or a part of a stack with a page is made and when it starts, until Docker itself ends. */
export async function watchStarts(onStart: () => void, onMade: () => void): Promise<void> {
  const events = await docker.getEvents({ filters: { type: ["container"], event: ["create", "start"] } });
  for await (const line of createInterface({ input: events })) {
    const { Action, Actor } = JSON.parse(line) as { Action?: string; Actor?: { Attributes?: Labels } };
    const { name = "", ...labels } = Actor?.Attributes ?? {};
    const listens = isFollowed(labels);
    if (Action === "create" && listens) onMade();
    if (Action === "start" && (listens || routerIn({ Names: [`/${name}`], Labels: trueLabels({ Names: [`/${name}`], Labels: labels }) }))) onStart();
  }
}

const SECOND = 1_000_000_000;
const [USUAL, PATIENT] = [5 * SECOND, 60 * SECOND];

/**
 * A computer that Swarm doesn't hear from three times in a row counts as dead, and all its apps are made anew,
 * without what they kept in their containers. That is meant for several computers, where another one takes over.
 * The only one there is was merely busy. Says whether Docker has more patience now than before.
 */
export async function bePatient(): Promise<boolean> {
  const [{ Version, Spec }, computers] = await Promise.all([docker.swarmInspect(), docker.listNodes()]);
  const isAlone = computers.length === 1;
  const [from, to] = isAlone ? [USUAL, PATIENT] : [PATIENT, USUAL];
  if (Spec.Dispatcher?.HeartbeatPeriod !== from) return false;
  await docker.swarmUpdate({ _query: { version: Version.Index }, _body: { ...Spec, Dispatcher: { HeartbeatPeriod: to } } });
  return isAlone;
}

/** The version before has ended by then, and Docker itself has had its chance. */
const SPARE_AFTER_MS = 60_000;

/**
 * If the old version of an app stops by itself while an update starts the new one, Docker starts another copy of the
 * new one for it. Once the update is over it ends that, except when it is very busy: then both stay, use the memory of
 * two, and do each job twice. Any other update has it count again. Answers with the apps that had one too many.
 */
export async function endSpareCopies(): Promise<string[]> {
  const services = await docker.listServices({ status: true }) as (Docker.Service & { ServiceStatus?: { RunningTasks?: number; DesiredTasks?: number } })[];
  const ended: string[] = [];
  for (const { ID, Spec, ServiceStatus, UpdateStatus } of services) {
    if ((ServiceStatus?.RunningTasks ?? 0) <= (ServiceStatus?.DesiredTasks ?? 0) || ["updating", "rollback_started"].includes(String(UpdateStatus?.State))) continue;
    const tasks = await docker.listTasks({ filters: { service: [ID], "desired-state": ["running"] } }) as { Slot?: number; Status?: { State?: string; Timestamp?: string } }[];
    const places = tasks.flatMap(({ Slot, Status }) => (Slot && Status?.State === "running" && Date.now() - Date.parse(Status.Timestamp ?? "") > SPARE_AFTER_MS ? [Slot] : []));
    if (new Set(places).size === places.length) continue;
    await change(ID, (spec) => spec);
    ended.push(Spec?.Name ?? ID);
  }
  return ended;
}

/**
 * Images without a name that nothing refers to, one by one, and what building
 * left behind above `cache` bytes. Says how many things went.
 */
export async function removeUnused(cache: number): Promise<number> {
  const [unnamed, ...users] = await Promise.all([docker.listImages({ filters: { dangling: ["true"] } }), listContainers(docker, { all: true }), docker.listServices()]);
  // A stopped app names its image only by this long number, and needs it to start again.
  const named = JSON.stringify(users);
  let removed = 0;
  for (const { Id, RepoDigests } of unnamed) {
    if ([Id, ...(RepoDigests ?? []).map((name) => name.split("@")[1])].some((id) => named.includes(id))) continue;
    // Without force, so Docker says no if something started to use it a moment ago.
    await docker.getImage(Id).remove().then(() => { removed += 1; }, () => {});
  }
  // The limit has two names: the first is for Docker before version 28.
  const { CachesDeleted } = await new Promise<{ CachesDeleted?: string[] | null }>((resolve, reject) => docker.modem.dial({
    path: "/build/prune?", method: "POST", options: { all: true, "keep-storage": cache, "reserved-space": cache }, statusCodes: { 200: true, 500: "server error" },
  }, (error, answer) => (error ? reject(error) : resolve(answer as { CachesDeleted?: string[] | null }))));
  return removed + (CachesDeleted?.length ?? 0);
}
