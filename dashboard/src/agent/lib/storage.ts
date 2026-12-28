/**
 * Storage that stays, for what an app saves. Whatever it saves anywhere else is
 * in its container, and a single app gets a new one whenever it stops or gets a
 * new version (loss.ts).
 */
import "server-only";
import { statfs } from "node:fs/promises";
import { posix } from "node:path";
import { Readable } from "node:stream";
import Docker from "dockerode";
import { unstable_rethrow } from "next/navigation";
import { alone } from "./backup/alone";
import { refuseWhilePutBack } from "./backup/hold";
import { fillVolumes, hasVolume } from "./containers";
import { Refusal } from "./core/route";
import { readImageVolumes } from "./docker";
import { applicationAction, createMount, noteWhatIsDeployed, readMounts, removeMount, request, requireServiceOwnership, type MountServiceType, type Service } from "./dokploy";
import { listContainers } from "./labels";
import { fileAt } from "./loss";
import { validateMount } from "./mounts";
import { arrived, change } from "./walls/docker";
import { isKind, readSaved } from "./walls/projects";

const docker = new Docker({ socketPath: process.env.DOCKER_SOCKET ?? "/var/run/docker.sock" });
/** These have to be empty when a program starts. What the one before left there would be in its way. */
const STARTS_EMPTY = /^\/(?:tmp|run|var\/(?:run|tmp|lock)|dev|proc|sys)(?:\/|$)/;
/** The app stands still while the new one starts. One that isn't well by then goes on as it was. */
const START_MS = 180_000;
const ASK_MS = 10_000;
/** Until then a new app is still getting ready, and nobody has used it. */
const NEW_MS = 60_000;
const LOOK_AGAIN_BYTES = 256 * 1024 ** 2;
const LEAST_FREE = 1024 ** 3;

const statusOf = (error: unknown) => (error as { statusCode?: number } | null)?.statusCode;
const isIn = (path: string, folder: string) => path.startsWith(`${folder}/`);
const hasNoName = ({ Type, Name = "" }: { Type?: string; Name?: string }) => Type === "volume" && /^[0-9a-f]{64}$/.test(Name);
/** As Docker writes it: "/data" */
const clean = (path: string) => posix.resolve("/", path);

/** "shop-x1y2z3-app-data". With a number if that is taken. */
export function volumeNameFor(appName: string, path: string, taken: ReadonlySet<string | null | undefined>): string {
  const plain = `${appName}${path.replace(/[^\w.-]+/g, "-")}`.slice(0, 110);
  let name = plain;
  for (let number = 2; taken.has(name); number++) name = `${plain}-${number}`;
  return name;
}

// ---- a folder of an app that is here already ----------------------------------------------------------------------

export interface Owner { type: MountServiceType; id: string; name: string; appName: string; serverId?: string | null }
interface Options {
  /** What its owner wants to call it. One that is there already is taken as it is. More folders get names made from it. */
  volumeName?: string;
  /** An app that has only just started begins anew with its storage. With half of what it is still writing it might never start. */
  unlessNew?: boolean;
  /** Something is about to be put back there, so what is there now isn't taken along. Nobody else touches the app meanwhile. */
  empty?: boolean;
  note?: (text: string) => void;
}

/** The app runs with its storage: "copied" with all that was there, "in use" if there was nothing yet. "saved": it has it from its next start on. */
export type Kept = "copied" | "in use" | "saved";

/**
 * From now on these folders stay, with all that is in them. For a moment the app stands still while that is copied, and then
 * it starts with the copy. If anything goes wrong, nothing has changed.
 */
export async function keepFolders(app: Owner, wanted: readonly string[], { volumeName, unlessNew, empty, note }: Options = {}): Promise<Kept> {
  const paths = [...new Set(wanted.map(clean))];
  if (paths.includes("/")) throw new Refusal("Choose a folder inside of the app, like /app/data.");
  if (isKind(app.type) && ["running", "queued"].includes((await readSaved(app.type, app.id)).deployments?.[0]?.status ?? "")) {
    throw new Refusal(`${app.name} is being put online right now. Try again when that is done.`, 409);
  }
  const taken = new Set((await readMounts(app.type, app.id)).map((mount) => mount.volumeName));
  const isThere = volumeName !== undefined && await hasVolume(volumeName);
  if (isThere && paths.length > 1) throw new Refusal(`${volumeName} is there already. Add it for one folder alone.`);
  const from = isThere ? null : await whoHas(app, paths);
  const folders: Folder[] = [];
  for (const [i, path] of paths.entries()) {
    const chosen = i === 0 ? volumeName : undefined;
    let volume = chosen ?? volumeNameFor(volumeName ?? app.appName, path, taken);
    // The app gave it up earlier. What is in there is older than what it has now.
    while (from && !chosen && await hasVolume(volume)) volume = volumeNameFor(volumeName ?? app.appName, path, taken.add(volume));
    taken.add(volume);
    folders.push({ path, volume, now: from?.folders.get(path) });
  }
  const save = async () => { for (const { path, volume } of folders) await createMount({ serviceType: app.type, serviceId: app.id, type: "volume", volumeName: volume, mountPath: path }); };
  if (!from || (unlessNew && Date.now() - from.since < NEW_MS)) {
    await save();
    return "saved";
  }
  let unused = true;
  const copies = from.folders.size > 0 && !empty;
  const start = () => fillVolumes(folders.map(({ volume, now }) => ({ volume, folder: posix.basename(now ?? "new") })), { image: from.image, frozen: from.id }, async (put) => {
    if (copies) {
      note?.(`Copying what is in ${[...from.folders.keys()].join(" and ")}`);
      const old = docker.getContainer(from.id);
      await old.pause();
      for (const { volume, now } of folders) if (now) await put(volume, Readable.from(whileThereIsRoom(await old.getArchive({ path: now }))));
    }
    await save();
    unused = false;
    unused = !(await startsWith(app.appName, from.id, folders));
    if (unused) throw new Refusal(`${app.name} doesn't start with its new storage, so nothing was changed.`);
  });
  try {
    await (empty ? start() : alone(`What “${app.name}” has saved is being copied into its new storage right now.`, () => { refuseWhilePutBack(app); return start(); }));
    await noteWhatIsDeployed(app.type, app.id, (await theirMounts(app, folders)).map(({ mountId }) => mountId));
  } catch (error) {
    if (unused) await forget(app, folders).catch((problem) => console.warn("[storage]", problem instanceof Error ? problem.message : problem));
    throw error;
  }
  return copies ? "copied" : "in use";
}

/** Whether it would start anew for that, or only have its storage from its next start on. */
export const wouldStartAnew = async (app: Owner, wanted: readonly string[], volumeName: string): Promise<boolean> =>
  !(await hasVolume(volumeName)) && (await whoHas(app, wanted.map(clean))) !== null;

/**
 * Folders that its image wants to keep, and that nobody gave it storage for. Docker gives each container a place of its own
 * there, without a name, and a single app gets a new, empty one at each start. Null: there is no container.
 */
export async function namelessFolders({ kind, appName }: Pick<Service, "kind" | "appName">): Promise<string[] | null> {
  const owner = kind === "compose" ? "com.docker.compose.project" : "com.docker.swarm.service.name";
  const containers = await listContainers(docker, { all: true, filters: { label: [`${owner}=${appName}`] } });
  // The newest comes first. The others are what is left of earlier starts.
  const now = kind === "compose" ? containers : containers.slice(0, 1);
  return now.length ? now.flatMap(({ Mounts }) => Mounts).filter(hasNoName).map(({ Destination }) => Destination).filter((path) => !STARTS_EMPTY.test(path)) : null;
}

/** `now`: where it really is in the app. Left out: the app has no such folder yet. */
interface Folder { path: string; volume: string; now?: string }

/** The ones that Docker wants to go on. One that has to go may still run for a while. */
async function copiesOf(appName: string): Promise<string[]> {
  const tasks = await docker.listTasks({ filters: { service: [appName], "desired-state": ["running"] } })
    // It was never started.
    .catch((error) => { if (statusOf(error) === 404) return []; throw error; }) as { Status?: { State?: string; ContainerStatus?: { ContainerID?: string } } }[];
  return tasks.flatMap(({ Status }) => (Status?.State === "running" && Status.ContainerStatus?.ContainerID) || []);
}

/** The copy of the app that runs, and which of these folders it has. Null: it is off. */
async function whoHas({ type, name, appName, serverId }: Owner, paths: readonly string[]): Promise<{ id: string; image: string; since: number; folders: Map<string, string> } | null> {
  if (type === "compose" || serverId) return null;
  const found = [];
  for (const id of await copiesOf(appName)) {
    const { Image, Mounts, State } = await docker.getContainer(id).inspect();
    const folders = new Map<string, string>();
    for (const path of paths) {
      const above = Mounts.find((mount) => isIn(path, mount.Destination) && !hasNoName(mount));
      if (above) throw new Refusal(`${name} keeps ${path} already: it is in ${above.Destination}, and that stays.`);
      const below = Mounts.find(({ Destination }) => isIn(Destination, path) && !paths.includes(Destination));
      if (below) throw new Refusal(`${name} has storage inside of ${path} already, for ${below.Destination}. Keep the other folders in ${path} one by one.`);
      const now = await folderAt(id, path);
      if (now) folders.set(path, now);
    }
    found.push({ id, image: Image, since: Date.parse(State.StartedAt), folders });
  }
  const full = found.filter(({ folders }) => folders.size);
  if (full.length > 1) throw new Refusal(`${full.length} copies of ${name} run at the same time, and each may have files of its own in ${paths.join(" and ")}. Let only one of them run first.`);
  return full[0] ?? found[0] ?? null;
}

/** Where it really is, for example at the end of a link. Null: there is no such folder. */
async function folderAt(id: string, path: string): Promise<string | null> {
  const look = (at: string) => fileAt(id, at, AbortSignal.timeout(ASK_MS));
  const it = await look(path);
  // Docker says no more than that something is wrong with a path that goes on after a file.
  const inside = await look(`${path}/.`).catch((error) => { if (it && statusOf(error) === 500) throw new Refusal(`${path} is a file. Give the folder that it is in.`); throw error; });
  return it && inside && (it.leadsTo || path);
}

/** A full disk would stop all other apps, too. */
async function* whileThereIsRoom(files: NodeJS.ReadableStream): AsyncGenerator<Buffer> {
  let size = 0, next = 0;
  for await (const chunk of files as AsyncIterable<Buffer>) {
    if ((size += chunk.length) > next) {
      next = size + LOOK_AGAIN_BYTES;
      const { bavail, bsize } = await statfs("/");
      if (bavail * bsize < LEAST_FREE) throw new Refusal("There isn't enough room on this computer's disk to copy it, so nothing was changed.");
    }
    yield chunk;
  }
}

/** False: it doesn't, and the old one goes on as if nothing had happened. */
async function startsWith(appName: string, old: string, folders: readonly Folder[]): Promise<boolean> {
  const { Spec: before } = await docker.getService(appName).inspect();
  const start = () => change(appName, (spec) => {
    const task = spec.TaskTemplate as Docker.ContainerTaskSpec;
    const others = task.ContainerSpec?.Mounts?.filter(({ Target }) => !folders.some(({ path }) => path === Target)) ?? [];
    const Mounts = [...others, ...folders.map(({ path, volume }) => ({ Type: "volume" as const, Source: volume, Target: path }))];
    // Going back by itself, Docker would start a new one without the storage.
    return { ...spec, UpdateConfig: { ...spec.UpdateConfig!, FailureAction: "pause" }, TaskTemplate: { ...task, ContainerSpec: { ...task.ContainerSpec, Mounts } } };
  });
  const goesOn = async () => (await copiesOf(appName)).includes(old);
  try {
    await start();
    await arrived(appName, AbortSignal.timeout(START_MS));
  } catch (error) {
    console.warn("[storage]", error instanceof Error ? error.message : error);
    // Once the new one ran, if only for a moment, Docker gives up the old one. What it had is only in the storage then.
    if (await goesOn()) {
      await change(appName, () => before);
      if (await goesOn()) return false;
      await start();
    }
  }
  return true;
}

const theirMounts = async ({ type, id }: Owner, folders: readonly Folder[]) =>
  (await readMounts(type, id)).filter(({ mountPath, volumeName }) => folders.some(({ path, volume }) => mountPath === path && volumeName === volume));

async function forget(app: Owner, folders: readonly Folder[]): Promise<void> {
  for (const { mountId } of await theirMounts(app, folders)) await removeMount(mountId);
  for (const { volume } of folders) {
    // The new ones that didn't start hold on to it.
    for (const { Id } of await docker.listContainers({ all: true, filters: { volume: [volume], label: [`com.docker.swarm.service.name=${app.appName}`] } })) {
      await docker.getContainer(Id).remove({ force: true });
    }
    if (await hasVolume(volume)) await docker.getVolume(volume).remove();
  }
}

// ---- a new app ----------------------------------------------------------------------------------------------------

interface Detail {
  name: string; appName: string; sourceType?: string | null; dockerImage?: string | null; serverId?: string | null;
  registryUrl?: string | null; username?: string | null; password?: string | null;
  mounts?: { mountId: string; mountPath?: string | null; volumeName?: string | null }[] | null;
}

/** "unknown": its image isn't here yet, and nobody else knows what it wants. */
export type Given = Kept | "nothing" | "unknown";

/**
 * For every folder that the image of a new app wants to keep. Without this, Docker gives each container an empty one of its own.
 * `used`: it runs already, and somebody may have saved something in it.
 */
export async function giveStorage(applicationId: string, used = false): Promise<Given> {
  const { name, appName, sourceType, dockerImage, serverId, registryUrl, username, password, mounts } = await request<Detail>(`application.one?applicationId=${encodeURIComponent(applicationId)}`);
  const ready = sourceType === "docker";
  // What another computer builds never gets here.
  if (serverId && !ready) return "nothing";
  const wanted = await readImageVolumes(ready ? dockerImage ?? "" : `${appName}:latest`, ready && !registryUrl && !username && !password);
  if (!wanted) return "unknown";
  const there = (mounts ?? []).map(({ mountId, mountPath, volumeName }) => ({ mountId, mountPath: mountPath ?? "", volumeName }));
  const folders = wanted.map(clean).filter((mountPath) => mountPath !== "/" && !STARTS_EMPTY.test(mountPath) && !validateMount({ type: "volume", mountPath, volumeName: "new" }, there));
  if (!folders.length) return "nothing";
  if (used) return keepFolders({ type: "application", id: applicationId, name, appName, serverId }, folders, { unlessNew: true });
  const taken = new Set(there.map(({ volumeName }) => volumeName));
  for (const mountPath of folders) {
    const volumeName = volumeNameFor(appName, mountPath, taken);
    taken.add(volumeName);
    await createMount({ serviceType: "application", serviceId: applicationId, type: "volume", volumeName, mountPath });
  }
  return "saved";
}

/** The same as soon as the image is here and the app runs. Nothing that somebody saved by then is lost. */
export async function giveStorageLater(applicationId: string, minutes = 30): Promise<void> {
  let given: Given = "unknown";
  for (const end = Date.now() + minutes * 60_000; Date.now() < end; await new Promise((next) => setTimeout(next, 5000))) {
    try {
      await requireServiceOwnership("application", applicationId);
      if (given === "unknown") given = await giveStorage(applicationId, true);
      if (given === "saved") await applicationAction(applicationId, "deploy");
      if (given !== "unknown") return;
    } catch (error) {
      unstable_rethrow(error);
      if (error instanceof Error && error.message === "Service unavailable.") return; // The app is gone.
      // It is still being put online, a copy is being made, or Dokploy is too busy to answer.
    }
  }
}
