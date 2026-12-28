/**
 * The containers Switchyard runs for itself: the assistant, its door, the model
 * engine, voice. Only ever touches containers, networks and volumes that carry
 * our label, so nothing here can hurt an app.
 */
import "server-only";
import { createHash } from "node:crypto";
import { hostname, platform } from "node:os";
import { PassThrough, type Readable } from "node:stream";
import { createInterface } from "node:readline";
import Docker from "dockerode";
import { isHeld, LIST, STORAGE_KEEPER, wakeFrozen } from "./backup/wake";
import { Refusal } from "./core/route";
import { demuxDockerFrames } from "./docker";

const socketPath = process.env.DOCKER_SOCKET ?? "/var/run/docker.sock";
const windowsPipe = platform() === "win32" && socketPath.replaceAll("\\", "/").toLowerCase().startsWith("//./pipe/");
const docker = new Docker({ socketPath });

/**
 * Where the dashboard and the assistant's door meet. Apps are not on it. The model engine and voice each have a closed
 * network of their own, except in development: a closed one can't open the port that a dashboard outside of Docker needs.
 */
export const CORE_NETWORK = "switchyard-core";
const OURS = "switchyard.managed";
const HASH = "switchyard.config-hash";
const MB = 1024 * 1024;

const isStatus = (error: unknown, status: number) => (error as { statusCode?: number } | null)?.statusCode === status;
const orNull = (error: unknown) => { if (isStatus(error, 404)) return null; throw error; };
/** `bytes`: how much is here already, for somebody who knows how much it will be. */
export type Notes = (text: string, progress: number | null, bytes?: number) => void;

/** What Docker knows about the computer it runs on. */
export const dockerInfo = (): Promise<{ OperatingSystem: string; NCPU: number; Runtimes?: Record<string, unknown>; DiscoveredDevices?: { ID: string }[] | null }> => docker.info();

export interface Box {
  name: string;
  image: string;
  /** The first one is where its name is known first. ["none"]: it can't reach anything. ["bridge"], ["host"]: Docker's own, where nobody finds it by its name. */
  networks: string[];
  env?: Record<string, string>;
  command?: string[];
  entrypoint?: string[];
  user?: string;
  /** Groups that everybody in it belongs to, by number, whatever their own is. */
  groups?: string[];
  workdir?: string;
  /** Volume or folder of this computer → path inside. ":ro" at the end of the path: only for reading. */
  volumes?: Record<string, string>;
  /** One file or folder of a volume, at a place of its own. Only for reading, unless it says `write`. */
  files?: { volume: string; file: string; at: string; write?: boolean }[];
  /** What has to be in its volumes before it starts: Docker refuses `files` that aren't there yet. */
  first?: BoxFile[];
  /** Folders of this computer. Unlike with `volumes`, one that isn't there is an error and isn't made. */
  folders?: { from: string; at: string; write: boolean }[];
  /** Ports the dashboard has to reach. Open on this computer itself only while the dashboard runs without a container. */
  ports?: number[];
  memoryMb?: number;
  /** When this computer runs out of memory, this one has to go before any app does. */
  goesFirst?: boolean;
  pids?: number;
  readOnly?: boolean;
  /** Path → options: { "/tmp": "size=64m" } */
  tmpfs?: Record<string, string>;
  /** Capabilities it keeps. All others are dropped. */
  capabilities?: string[];
  /** All of the computer's NVIDIA cards. */
  gpus?: boolean;
  /** "/dev/dri" */
  devices?: string[];
  /** How long it may take to end by itself. */
  stopSeconds?: number;
  /** For programs that start others and don't clean up after them. */
  init?: boolean;
  /** Does one thing and ends, instead of being started again whenever it does. See `startOnce`. */
  once?: boolean;
  /** A disposable one-shot worker whose exit status and logs won't be read by followBox. */
  autoRemove?: boolean;
  /** Anything else that has to make a new container when it changes, such as the text of a file copied in. */
  stamp?: string;
  labels?: Record<string, string>;
  hosts?: string[];
}

// ---- where the dashboard itself runs ------------------------------------------------------------------------------

interface Self {
  id: string; image: string;
  /** Its port on the computer itself, and whether other computers can't reach it there. */
  listens: { port: number; onlyHere: boolean } | null;
}
const g = globalThis as unknown as { __switchyardSelf?: Promise<Self | null> };

/** The dashboard's own container, or null while it runs directly on the computer (development). */
export function ownContainer(): Promise<Self | null> {
  return (g.__switchyardSelf ??= docker.getContainer(hostname()).inspect()
    .then((self) => {
      const [at] = (self.HostConfig.PortBindings as Record<string, { HostIp: string; HostPort: string }[] | null> | null)?.["3001/tcp"] ?? [];
      return { id: self.Id, image: self.Config.Image, listens: at?.HostPort ? { port: Number(at.HostPort), onlyHere: at.HostIp.startsWith("127.") } : null };
    })
    .catch((error) => {
      if (!isStatus(error, 404)) g.__switchyardSelf = undefined;
      return null;
    }));
}

/** How one of our containers reaches the dashboard. */
export async function dashboardAddress(): Promise<string> {
  return (await ownContainer()) ? "http://switchyard:3001" : `http://host.docker.internal:${process.env.PORT ?? 3001}`;
}

/** How the dashboard reaches a port of one of our containers. Null: it isn't there or isn't running. */
export async function addressOf(name: string, port: number): Promise<string | null> {
  if (await ownContainer()) return `${name}:${port}`;
  const found = await docker.getContainer(name).inspect().catch(orNull);
  const published = found?.NetworkSettings.Ports?.[`${port}/tcp`]?.[0]?.HostPort;
  return published ? `127.0.0.1:${published}` : null;
}

// ---- networks -----------------------------------------------------------------------------------------------------

/** Without this the computer itself has an address in there, and with it everything that listens on the computer. */
const ISOLATED = { "com.docker.network.bridge.gateway_mode_ipv4": "isolated", "com.docker.network.bridge.gateway_mode_ipv6": "isolated" };

/** Docker knows ISOLATED since 28 (API 1.48). 27 refuses it, and older ones write it down and ignore it. */
async function refuseOldDocker(who: string): Promise<void> {
  const { ApiVersion, Version, Platform } = await docker.version();
  if (Number(ApiVersion.split(".")[1]) >= 48) return;
  // Its owner knows another number: that of the program with the window.
  const [, desktop] = /^Docker Desktop ([\d.]+)/.exec(Platform?.Name ?? "") ?? [];
  const [needed, here, how] = desktop ? ["Docker Desktop 4.39", desktop, "Update it in its settings, under Software updates"] : ["Docker 28", `Docker ${Version}`, "Update Docker"];
  throw new Refusal(`${who} needs ${needed} or newer, and this computer has ${here}. With an older one it could reach the other programs here. ${how}, then it can start.`, 409);
}

/** What it says of itself isn't enough: a network that Docker 26 made says ISOLATED and has this computer in it, also after an update. */
const isClosed = ({ Internal, Options, IPAM }: Docker.NetworkInspectInfo): boolean =>
  Internal && Object.entries(ISOLATED).every(([key, value]) => Options?.[key] === value) && !IPAM?.Config?.some(({ Gateway }) => Gateway);

interface NetworkOptions {
  /** Its containers reach each other and nothing else, not even this computer. */
  closed?: boolean;
  /** Who will live in it, for the sentence when it can't be closed: "The assistant" */
  who?: string;
}

/** Whoever needs a closed one asks for it before anything is fetched: only then it is known whether this computer can do that. */
export async function ensureNetwork(name: string, { closed = false, who = "This" }: NetworkOptions = {}): Promise<Docker.NetworkInspectInfo> {
  if (closed) await refuseOldDocker(who);
  const look = () => docker.getNetwork(name).inspect() as Promise<Docker.NetworkInspectInfo>;
  let network = await look().catch(orNull) as Docker.NetworkInspectInfo | null;
  if (!network) {
    await docker.createNetwork({ Name: name, Driver: "bridge", CheckDuplicate: true, Internal: closed, Labels: { [OURS]: "true" }, ...(closed ? { Options: ISOLATED } : {}) });
    network = await look();
  }
  if (closed && !isClosed(network)) {
    throw new Refusal(`There is a network called ${name} on this computer that isn't closed off, so nothing was started in it. Remove it with “docker network rm ${name}”. Switchyard makes a new one.`, 409);
  }
  return network;
}

/** A network with the dashboard on it. */
export async function ensureJoinedNetwork(name: string, options?: NetworkOptions): Promise<void> {
  const { Containers = {} } = await ensureNetwork(name, options) as { Containers?: Record<string, unknown> };
  const self = await ownContainer();
  if (!self || self.id in Containers) return;
  await docker.getNetwork(name).connect({ Container: self.id, EndpointConfig: { Aliases: ["switchyard"] } })
    // Another request was faster.
    .catch((error) => { if (!isStatus(error, 403)) throw error; });
}

/** The network where our own containers meet, with the dashboard on it. */
export const ensureCoreNetwork = (): Promise<void> => ensureJoinedNetwork(CORE_NETWORK);

/** After its containers. Docker keeps it as long as one of them is on it. */
export async function removeNetwork(name: string): Promise<void> {
  const known = await docker.getNetwork(name).inspect().catch(orNull) as Docker.NetworkInspectInfo | null;
  if (!known) return;
  if (known.Labels?.[OURS] !== "true") throw new Error(`There is a network called ${name} that Switchyard didn't make.`);
  await docker.getNetwork(known.Id).remove();
}

// ---- images -------------------------------------------------------------------------------------------------------

export async function hasImage(image: string): Promise<boolean> {
  return (await docker.getImage(image).inspect().catch(orNull)) !== null;
}

const inMb = (bytes: number) => (bytes >= 1024 * MB ? `${(bytes / 1024 / MB).toFixed(1)} GB` : `${Math.round(bytes / MB)} MB`);

export async function pullImage(image: string, note?: Notes, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const stream = await docker.pull(image, {}) as NodeJS.ReadableStream & { destroy(): void };
  const abort = () => stream.destroy();
  signal?.addEventListener("abort", abort, { once: true });
  const layers = new Map<string, { current: number; total: number }>();
  try {
    await new Promise<void>((resolve, reject) => {
      stream.on("close", () => { if (signal?.aborted) reject(signal.reason); });
      docker.modem.followProgress(stream, (error: Error | null) => (error ? reject(error) : resolve()), (event: { id?: string; status?: string; error?: string; progressDetail?: { current?: number; total?: number } }) => {
        const { id, status = "", error, progressDetail } = event;
        // Docker says yes at the beginning. What goes wrong after that only stands here.
        if (error) return reject(new Error(error));
        if (!id) return;
        // Unpacking counts from zero again: only the download is shown.
        if (status === "Downloading" && progressDetail?.total) layers.set(id, { current: progressDetail.current ?? 0, total: progressDetail.total });
        const layer = layers.get(id);
        if (layer && /^(Verifying|Download complete|Extracting|Pull complete)/.test(status)) layer.current = layer.total;
        const all = [...layers.values()];
        const total = all.reduce((sum, one) => sum + one.total, 0);
        const done = all.reduce((sum, one) => sum + one.current, 0);
        // The sizes of the layers become known one after the other, so a percentage would jump back.
        if (total) note?.(done >= total ? "Unpacking it" : `${inMb(done)} of ${inMb(total)}`, null, done);
      });
    });
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

export async function ensureImage(image: string, note?: Notes, signal?: AbortSignal): Promise<void> {
  if (!(await hasImage(image))) await pullImage(image, note, signal);
}

/** False: it stays, because something else on this computer uses it. */
export async function removeImage(image: string): Promise<boolean> {
  const known = await docker.getImage(image).inspect().catch(orNull);
  if (!known) return true;
  // Somebody else has fetched it under a name of their own. Docker would take that one away, too.
  if (known.RepoTags?.some((name) => name !== image)) return false;
  return docker.getImage(image).remove().then(() => true, (error) => {
    if (isStatus(error, 404)) return true;
    if (isStatus(error, 409)) return false;
    throw error;
  });
}

// ---- containers ---------------------------------------------------------------------------------------------------

type Inspected = Docker.ContainerInspectInfo;
const isOurs = (info: Inspected) => info.Config.Labels?.[OURS] === "true";
/** dockerode's types don't know this field. */
const patienceOf = (info: Inspected) => (info.Config as { StopTimeout?: number }).StopTimeout ?? 10;

async function ours(name: string): Promise<Inspected | null> {
  const info = await docker.getContainer(name).inspect().catch(orNull);
  if (info && !isOurs(info)) throw new Error(`There is a container called ${name} that Switchyard didn't make.`);
  return info;
}

/** The backup program starts it again itself. Before that, only half of its files may be there. */
async function refuseIfHeld(info: Inspected | null): Promise<void> {
  if (info && !info.State.Running && await isHeld(info.Id)) throw new Refusal("What it has saved is being put back from a copy. It starts again by itself after that.", 409);
}

function optionsOf(box: Box, inContainer: boolean, hash: string): Docker.ContainerCreateOptions {
  const ports = box.ports?.map((port) => `${port}/tcp`) ?? [];
  return {
    name: box.name,
    Image: box.image,
    Env: Object.entries(box.env ?? {}).map(([key, value]) => `${key}=${value}`),
    ...(box.command ? { Cmd: box.command } : {}),
    ...(box.entrypoint ? { Entrypoint: box.entrypoint } : {}),
    ...(box.user ? { User: box.user } : {}),
    ...(box.workdir ? { WorkingDir: box.workdir } : {}),
    Labels: { ...box.labels, [OURS]: "true", [HASH]: hash },
    ExposedPorts: Object.fromEntries(ports.map((port) => [port, {}])),
    ...(["none", "bridge", "host"].includes(box.networks[0]) ? {} : { NetworkingConfig: { EndpointsConfig: { [box.networks[0]]: { Aliases: [box.name] } } } }),
    // The check that is built into its image is about what the image usually does. Otherwise Docker calls the door unhealthy, which works.
    ...(box.once || box.entrypoint ? { Healthcheck: { Test: ["NONE"] } } : {}),
    ...(box.stopSeconds ? { StopTimeout: box.stopSeconds } : {}),
    HostConfig: {
      NetworkMode: box.networks[0],
      Binds: Object.entries(box.volumes ?? {}).map(([from, to]) => `${from}:${to}`),
      Mounts: [
        // Subpaths are pre-populated. Copying the image directory into a file mount fails for existing targets.
        ...(box.files ?? []).map(({ volume, file, at, write }) => ({ Type: "volume" as const, Source: volume, Target: at, ReadOnly: !write, VolumeOptions: { Subpath: file, NoCopy: true } as Docker.MountSettings["VolumeOptions"] })),
        ...(box.folders ?? []).map(({ from, at, write }) => ({ Type: "bind" as const, Source: from, Target: at, ReadOnly: !write })),
      ],
      ...(box.groups ? { GroupAdd: box.groups } : {}),
      ...(box.init ? { Init: true } : {}),
      PortBindings: inContainer ? {} : Object.fromEntries(ports.map((port) => [port, [{ HostIp: "127.0.0.1", HostPort: "" }]])),
      RestartPolicy: { Name: box.once ? "no" : "unless-stopped" },
      ...(box.once && box.autoRemove ? { AutoRemove: true } : {}),
      CapDrop: ["ALL"],
      CapAdd: box.capabilities ?? [],
      // On Fedora and the like, a folder of the owner's would be closed to every container otherwise.
      SecurityOpt: ["no-new-privileges", ...(box.folders ? ["label=disable"] : [])],
      PidsLimit: box.pids ?? 512,
      ...(box.memoryMb ? { Memory: box.memoryMb * MB, MemorySwap: box.memoryMb * MB } : {}),
      ...(box.goesFirst ? { OomScoreAdj: 800 } : {}),
      ...(box.readOnly ? { ReadonlyRootfs: true } : {}),
      ...(box.tmpfs ? { Tmpfs: box.tmpfs } : {}),
      ...(box.hosts ? { ExtraHosts: box.hosts } : {}),
      ...(box.gpus ? { DeviceRequests: [{ Driver: "nvidia", Count: -1, Capabilities: [["gpu"]] }] } : {}),
      ...(box.devices ? { Devices: box.devices.map((path) => ({ PathOnHost: path, PathInContainer: path, CgroupPermissions: "rwm" })) } : {}),
      // A talkative container must not fill the disk.
      LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } },
    },
  };
}

/** It knows its networks by their numbers. One that was removed and made again has another, and then Docker can't start it anymore. */
async function lostANetwork({ NetworkSettings: { Networks } }: Inspected): Promise<boolean> {
  for (const [name, { NetworkID }] of Object.entries(Networks)) {
    const network = await docker.getNetwork(name).inspect().catch(orNull) as Docker.NetworkInspectInfo | null;
    if (NetworkID && network?.Id !== NetworkID) return true;
  }
  return false;
}

/** A container that is never started takes them there. */
async function bringFirst({ image, volumes }: Box, files: readonly BoxFile[], name: string): Promise<void> {
  const carrier = await docker.createContainer(optionsOf({ name, image, volumes, networks: ["none"] }, true, ""));
  try { await putFiles(name, files); } finally { await carrier.remove({ force: true }); }
}

export type Ensured = "unchanged" | "started" | "created" | "replaced";

/**
 * Makes the container be there and run as described. The same description again
 * changes nothing. If a changed one doesn't start, the old one is put back.
 * `prepare` runs between creating and starting, to copy files in.
 */
export async function ensureBox(box: Box, prepare?: (name: string) => Promise<void>): Promise<Ensured> {
  const inContainer = (await ownContainer()) !== null;
  const hash = createHash("sha256").update(JSON.stringify([box, inContainer])).digest("hex");
  const now = await ours(box.name);
  await refuseIfHeld(now);
  const same = now?.Config.Labels[HASH] === hash;
  if (same && now.State.Running) return "unchanged";
  // Docker would make them by itself, but without our label, and then nobody finds them when everything has to go.
  const volumes = [...Object.keys(box.volumes ?? {}), ...(box.files ?? []).map(({ volume }) => volume)].filter((name) => name.startsWith("switchyard-"));
  for (const name of new Set(volumes)) await docker.createVolume({ Name: name, Labels: { [OURS]: "true" } });
  const aside = `${box.name}-old`;
  // Left over from an attempt that was cut off.
  if (await ours(aside)) await docker.getContainer(aside).remove({ force: true });
  if (box.first) await bringFirst(box, box.first, aside);
  if (same && !(await lostANetwork(now))) {
    // 304: it has been started meanwhile, such as by Docker itself in the middle of a restart.
    await docker.getContainer(now.Id).start().catch((error) => { if (!isStatus(error, 304)) throw error; });
    return "started";
  }
  if (now) await docker.getContainer(now.Id).rename({ name: aside });
  try {
    const made = await docker.createContainer(optionsOf(box, inContainer, hash));
    for (const network of box.networks.slice(1)) {
      await docker.getNetwork(network).connect({ Container: made.id, EndpointConfig: { Aliases: [box.name] } });
    }
    await prepare?.(box.name);
    // Two of them must never use the same files at the same time.
    if (now?.State.Running) await docker.getContainer(now.Id).stop({ t: box.stopSeconds ?? 10 });
    await made.start();
  } catch (error) {
    if ((await ours(box.name))?.Id !== now?.Id) await docker.getContainer(box.name).remove({ force: true }).catch(orNull);
    if (now) {
      await docker.getContainer(now.Id).rename({ name: box.name });
      if (now.State.Running) await docker.getContainer(now.Id).start().catch(() => {});
    }
    throw error;
  }
  if (now) await docker.getContainer(now.Id).remove({ force: true });
  return now ? "replaced" : "created";
}

/** Starts a container that does one thing and ends. `followBox` tells what comes of it, also after a restart of the dashboard. */
export async function startOnce(box: Box, files: readonly BoxFile[] = []): Promise<void> {
  if ((await ours(box.name))?.State.Running) throw new Error(`${box.name} is still busy.`);
  await removeBox(box.name);
  const made = await docker.createContainer(optionsOf({ ...box, once: true }, (await ownContainer()) !== null, ""));
  try {
    if (files.length) await putFiles(box.name, files);
    await made.start();
  } catch (error) {
    await made.remove({ force: true }).catch(orNull);
    throw error;
  }
}

/** Everything it said, from its first word, until it ends for good. Then it is removed. Aborting asks it to end and still waits for that. */
export async function followBox(name: string, onLine: (line: string, complaint: boolean) => void, signal?: AbortSignal): Promise<{ code: number }> {
  const info = await ours(name);
  if (!info) throw new Error(`${name} isn't there.`);
  const container = docker.getContainer(info.Id);
  const stop = () => void container.stop({ t: patienceOf(info) }).catch(() => {});
  if (signal?.aborted) stop();
  signal?.addEventListener("abort", stop, { once: true });
  const passedOn = [0, 0];
  try {
    for (;;) {
      const stream = await container.logs({ follow: true, stdout: true, stderr: true });
      const out = new PassThrough();
      const err = new PassThrough();
      docker.modem.demuxStream(stream, out, err);
      const ends = [out, err].map((from, i) => new Promise<void>((resolve) => {
        let line = 0;
        createInterface({ input: from }).on("line", (text) => {
          if (++line <= passedOn[i]) return;
          passedOn[i] = line;
          onLine(text, i === 1);
        }).on("close", resolve);
      }));
      stream.on("end", () => { out.end(); err.end(); }).on("error", () => { out.end(); err.end(); });
      await Promise.all(ends);
      const { State } = await container.inspect();
      if (!State.Running) {
        await container.remove({ force: true }).catch(orNull);
        return { code: State.ExitCode };
      }
      // Docker starts it again, because it was told to go on after a power cut. Its lines then come from the first one on.
      // `container.wait` would only answer when that has ended as well.
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}

export interface BoxState {
  running: boolean;
  /** One of its programs was ended because there was no memory left. That stands here until it is started again. */
  outOfMemory: boolean;
  startedAt: number | null;
  /** Of the check that is built into its image. Null: it has none. */
  health: "starting" | "healthy" | "unhealthy" | null;
  /** Why it ended, for the log. */
  exitCode: number;
  restarts: number;
  image: string;
  /** The immutable image Docker actually used, even if the configured tag has since moved. */
  imageId: string;
}

export async function boxState(name: string): Promise<BoxState | null> {
  const info = await ours(name);
  if (!info) return null;
  const health = info.State.Health?.Status;
  return {
    running: info.State.Running && !info.State.Restarting, outOfMemory: info.State.OOMKilled,
    startedAt: info.State.Running ? Date.parse(info.State.StartedAt) : null,
    health: health === "starting" || health === "healthy" || health === "unhealthy" ? health : null,
    exitCode: info.State.ExitCode, restarts: info.RestartCount, image: info.Config.Image, imageId: info.Image,
  };
}

/** Ends it and leaves it there. It stays off until somebody starts it, also after a restart of the computer. */
export async function stopBox(name: string): Promise<void> {
  const info = await ours(name);
  if (info?.State.Running) await docker.getContainer(info.Id).stop({ t: patienceOf(info) }).catch((error) => { if (!isStatus(error, 304)) throw error; });
}

export async function restartBox(name: string): Promise<void> {
  const info = await ours(name);
  await refuseIfHeld(info);
  if (info) await docker.getContainer(info.Id).restart({ t: patienceOf(info) });
}

export async function removeBox(name: string): Promise<void> {
  // Also what `ensureBox` had put aside when it was cut off: it would hold on to the volumes.
  for (const info of [await ours(name), await ours(`${name}-old`)]) if (info) await docker.getContainer(info.Id).remove({ force: true });
}

/** A one-shot worker has no replacement or "-old" companion. Docker may already have removed it. */
export async function removeDisposableBox(name: string): Promise<void> {
  const info = await ours(name);
  if (!info) return;
  if (info.Name !== `/${name}` || !info.HostConfig.AutoRemove || info.HostConfig.NetworkMode !== "none") {
    throw new Error(`The container ${name} isn't the expected disposable worker.`);
  }
  await docker.getContainer(info.Id).remove({ force: true }).catch(orNull);
}

/** Starts a program that ends by itself, closed in from all sides, and leaves nothing behind. The answer ends it earlier. */
export async function runOnce(image: string, command: string[], labels: Record<string, string> = {}): Promise<() => Promise<void>> {
  const made = await docker.createContainer({
    Image: image, Cmd: command, Labels: { ...labels, [OURS]: "true" },
    HostConfig: {
      AutoRemove: true, NetworkMode: "none", ReadonlyRootfs: true, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"],
      Memory: 128 * MB, MemorySwap: 128 * MB, PidsLimit: 128,
    },
  });
  await made.start();
  return () => made.kill();
}

export const hasVolume = async (name: string): Promise<boolean> => (await docker.getVolume(name).inspect().catch(orNull)) !== null;

/** Volumes keep what matters, so this is only for something the owner wants gone. */
export async function removeVolume(name: string): Promise<void> {
  if (!(await hasVolume(name))) return;
  if (!name.startsWith("switchyard-")) throw new Error(`${name} is not a volume of Switchyard.`);
  await docker.getVolume(name).remove();
}

/**
 * New volumes, and a container that never runs as the way to put files into them. `frozen` is the app that stands still
 * meanwhile. It is written down on it first, so that it goes on even if Switchyard ends in the middle of this
 * (backup/wake.ts). `folder`: what it is called in the files that come, so that it gets the right owner itself, too.
 */
export async function fillVolumes<T>(
  volumes: readonly { volume: string; folder: string }[], { image, frozen }: { image: string; frozen: string },
  work: (put: (volume: string, files: Readable) => Promise<void>) => Promise<T>,
): Promise<T> {
  // Left over from an attempt that was cut off.
  await wakeFrozen(STORAGE_KEEPER);
  const at = (name: string) => `/into-${volumes.findIndex(({ volume }) => volume === name)}`;
  const { id } = await docker.createContainer({
    name: STORAGE_KEEPER, Image: image, Cmd: ["-"], Labels: { [OURS]: "true", [LIST]: `frozen:${frozen}` },
    HostConfig: { NetworkMode: "none", Mounts: volumes.map(({ volume, folder }) => ({ Type: "volume", Source: volume, Target: `${at(volume)}/${folder}` })) },
  });
  try {
    return await work(async (volume, files) => {
      // Docker would wait for the rest forever.
      const stop = new AbortController();
      files.once("error", () => stop.abort());
      await docker.getContainer(id).putArchive(files, { path: at(volume), abortSignal: stop.signal }).catch((error) => { throw files.errored ?? error; });
    });
  } finally {
    await wakeFrozen(STORAGE_KEEPER);
  }
}

/** Its last lines, both what it said and what it complained about. */
export async function boxLog(name: string, lines = 60): Promise<string> {
  if (!(await ours(name))) return "";
  const raw = await docker.getContainer(name).logs({ stdout: true, stderr: true, tail: lines }) as unknown as Buffer;
  return demuxDockerFrames(raw).trim();
}

export interface BoxUse { memory: { used: number; limit: number } | null; cpu: number | null }

/** Takes about a second: Docker measures the processor over that time. */
export async function boxUse(name: string): Promise<BoxUse> {
  if (!(await ours(name))) return { memory: null, cpu: null };
  const stats = await docker.getContainer(name).stats({ stream: false }) as unknown as {
    memory_stats: { usage?: number; limit?: number; stats?: { inactive_file?: number } };
    cpu_stats: { cpu_usage: { total_usage: number }; system_cpu_usage?: number; online_cpus?: number };
    precpu_stats: { cpu_usage: { total_usage: number }; system_cpu_usage?: number };
  };
  const { usage, limit, stats: detail } = stats.memory_stats;
  const system = (stats.cpu_stats.system_cpu_usage ?? 0) - (stats.precpu_stats.system_cpu_usage ?? 0);
  const own = stats.cpu_stats.cpu_usage.total_usage - stats.precpu_stats.cpu_usage.total_usage;
  return {
    memory: usage && limit ? { used: usage - (detail?.inactive_file ?? 0), limit } : null,
    cpu: system > 0 ? Math.min(1, Math.max(0, own / system)) : null,
  };
}

// ---- commands and files -------------------------------------------------------------------------------------------

export interface Ran { code: number; out: string; err: string; /** What it wrote, as it is. */ bytes: Buffer }
/** For a line protocol. Sending null closes the program's input. */
export type BoxInput = (send: (line: string | null) => void) => void;
const MOST_OUTPUT = 4 * MB;

/** Runs a program in one of our containers. The command and its arguments are always passed as separate words. */
export async function runInBox(
  name: string, command: string[],
  { user, signal, input, onInput, onLine, most = MOST_OUTPUT }: { user?: string; signal?: AbortSignal; input?: Buffer; onInput?: BoxInput; onLine?: (line: string) => void; most?: number } = {},
): Promise<Ran> {
  if (input && onInput) throw new Error("Choose either a buffer or interactive input.");
  if (!(await ours(name))) throw new Error(`${name} isn't there.`);
  signal?.throwIfAborted();
  // A Windows named pipe closes both directions on end(). Give the child EOF
  // after the exact byte count instead. Input stays on stdin, never in argv.
  const framed = windowsPipe && input !== undefined;
  const cmd = framed
    ? ["/bin/sh", "-c", 'count=$1; shift; head -c "$count" | exec "$@"', "sh", String(input.length), ...command]
    : command;
  const stdin = input !== undefined || !!onInput;
  const run = await docker.getContainer(name).exec({
    Cmd: cmd, AttachStdout: true, AttachStderr: true, AttachStdin: stdin, Tty: false, ...(user ? { User: user } : {}),
  });
  const stream = await run.start({ hijack: true, stdin });
  const abort = () => stream.destroy();
  signal?.addEventListener("abort", abort, { once: true });
  const out = new PassThrough();
  const err = new PassThrough();
  docker.modem.demuxStream(stream, out, err);
  const parts = { out: [] as Buffer[], err: [] as Buffer[] };
  let size = 0;
  for (const [key, from] of [["out", out], ["err", err]] as const) {
    from.on("data", (chunk: Buffer) => { if ((size += chunk.length) <= most) parts[key].push(chunk); });
  }
  if (onLine) createInterface({ input: out }).on("line", onLine);
  if (input) { stream.write(input); if (!framed) stream.end(); }
  try {
    await new Promise<void>((resolve, reject) => {
      stream.on("end", resolve);
      stream.on("close", () => (signal?.aborted ? reject(signal.reason) : resolve()));
      stream.on("error", reject);
      if (signal?.aborted) abort();
      else onInput?.((line) => {
        if (!stream.writable || signal?.aborted) return;
        if (line === null) stream.end();
        else stream.write(line + "\n");
      });
    });
  } finally {
    signal?.removeEventListener("abort", abort);
    if (framed || onInput) stream.destroy();
    out.end();
    err.end();
  }
  const { ExitCode } = await run.inspect();
  const bytes = Buffer.concat(parts.out);
  return { code: ExitCode ?? -1, bytes, get out() { return bytes.toString("utf8"); }, err: Buffer.concat(parts.err).toString("utf8") };
}

export interface BoxFile { path: string; content: string | Buffer; mode?: number; owner?: number; /** The owner's own, if there is no other. */ group?: number }

/** One file after the other in the old, simple tar format that Docker reads. A path that ends with "/" is a folder. */
export function tarOf(files: readonly BoxFile[]): Buffer {
  const blocks: Buffer[] = [];
  for (const { path, content, mode = path.endsWith("/") ? 0o755 : 0o644, owner = 0, group = owner } of files) {
    const name = path.replace(/^\/+/, "");
    const cut = Buffer.byteLength(name) <= 100 ? -1 : name.lastIndexOf("/", 154);
    const [prefix, base] = cut < 0 ? ["", name] : [name.slice(0, cut), name.slice(cut + 1)];
    if (Buffer.byteLength(base) > 100 || Buffer.byteLength(prefix) > 155) throw new Error(`The path ${path} is too long.`);
    const body = typeof content === "string" ? Buffer.from(content) : content;
    const header = Buffer.alloc(512);
    const octal = (value: number, at: number, length: number) => header.write(`${value.toString(8).padStart(length - 1, "0")}\0`, at, "ascii");
    header.write(base, 0, "utf8");
    octal(mode, 100, 8);
    octal(owner, 108, 8);
    octal(group, 116, 8);
    octal(body.length, 124, 12);
    octal(Math.floor(Date.now() / 1000), 136, 12);
    header.write("        ", 148, "ascii");
    header.write(path.endsWith("/") ? "5" : "0", 156, "ascii");
    header.write("ustar\x0000", 257, "latin1");
    header.write(prefix, 345, "utf8");
    header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148, "ascii");
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

/** Copies files into one of our containers, running or not. The folders have to be there. If its own files are read-only, `into` has to be one of its volumes. */
export async function putFiles(name: string, files: readonly BoxFile[], into = "/"): Promise<void> {
  if (!(await ours(name))) throw new Error(`${name} isn't there.`);
  await docker.getContainer(name).putArchive(tarOf(files), { path: into });
}
