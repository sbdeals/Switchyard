/**
 * What an app would lose. Whatever it writes outside of its storage lives in
 * its container, and a single app gets a new one whenever it stops, restarts or
 * gets a new version. Docker knows what was written there. Most of it is noise;
 * what remains is what somebody would miss.
 */
import "server-only";
import type { IncomingMessage } from "node:http";
import Docker from "dockerode";
import type { Service } from "./dokploy";
import { listContainers } from "./labels";

const docker = new Docker({ socketPath: process.env.DOCKER_SOCKET ?? "/var/run/docker.sock" });

/** Docker compares all files of the app with its image. For a big one that takes 15 seconds. */
const LOOK_MS = 25_000;
const MOST_BYTES = 8 * 1024 ** 2;
/** Docker tells their times one after the other, 5 ms each. */
const MOST_FILES = 400;
/** Between the question and the answer nobody has to look again. But where nothing was found, something can be saved at any moment. */
const KEEP_MS = 15_000;
const KEEP_NOTHING_MS = 3_000;
/** What a program wrote only in its first seconds, it writes again at its next start. */
const START_MS = 10_000;
const SETTINGS_MS = 60_000;

const CHANGED = 0, ADDED = 1, DELETED = 2;
/** Folders, links and the like, as Go writes them down. */
const NO_FILE = (1 << 31) | (1 << 27) | (1 << 26) | (1 << 25) | (1 << 24) | (1 << 21);
/** Temporary files, caches, logs, byte code, what programs download for themselves, and what somebody typed into a terminal. */
const NOISE = new RegExp([
  "^/(?:tmp|run|var/(?:run|tmp|lock)|dev|proc|sys)(?:/|$)",
  "/(?:\\.?cache|caches|_cacache|__pycache__|te?mp|_?logs?|\\.next|node_modules|(?:site|dist)-packages|supervise|\\.s6-svscan)(?:/|$)",
  "\\.(?:py[co]|pid|sock|lock|tmp|log(?:\\.\\d+)?)$|/\\.\\w+_history$",
].join("|"), "i");
/** Visitors choose names, too. On a card or before an AI, one with a space in it could be a sentence. */
const PLAIN = /^[\p{L}\p{N}._@+~()-]{1,60}$/u;
const LONGEST = 120;

interface Place { path: string; at: number }
/** What is in one of its containers. */
interface Part { id: string; places: Place[] }

export interface Loss {
  /** "unknown": nobody could find out. That is never shown as "nothing". */
  state: "nothing" | "something" | "unknown";
  /** Up to three folders or files, the newest first. */
  places: string[];
  /** How many more there are. */
  more: number;
  /** It wrote something right after it started. Programs do that every time, but nobody can be sure that it wasn't more. */
  early: boolean;
  parts: Part[];
}

interface Look { files: Place[]; isNew(folder: string): boolean; nameless: Place[]; mounts: string[]; early: boolean; all: boolean }
type App = Pick<Service, "kind" | "appName" | "serverId"> & { composeType?: string | null };

const statusOf = (error: unknown) => (error as { statusCode?: number } | null)?.statusCode;
const up = (path: string) => path.slice(0, path.lastIndexOf("/"));
const isIn = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);
/** Compose stops its containers and starts the same ones again. It makes new ones only for what has changed. */
export const keepsContainers = ({ kind, composeType }: App): boolean => kind === "compose" && composeType !== "stack";

const ask = (path: string, method: "GET" | "HEAD", signal: AbortSignal, options?: { path: string }) => new Promise<IncomingMessage>((resolve, reject) => docker.modem.dial(
  { path, method, options, isStream: true, statusCodes: { 200: true }, abortSignal: signal }, (error, answer) => (error ? reject(error) : resolve(answer as IncomingMessage)),
));

/** Null for its body: nothing was written. `all`: it wasn't longer than anybody wants to read. */
async function changesOf(id: string, signal: AbortSignal): Promise<{ changes: { Path: string; Kind: number }[]; all: boolean }> {
  let text = "";
  for await (const chunk of (await ask(`/containers/${id}/changes`, "GET", signal)).setEncoding("utf8")) {
    text += chunk;
    if (text.length > MOST_BYTES) return { changes: JSON.parse(`${text.slice(0, text.lastIndexOf("},"))}}]`), all: false };
  }
  return { changes: JSON.parse(text) ?? [], all: true };
}

/** Its size and when it was written, or null when it isn't there (anymore). `leadsTo`: where a link ends. */
export async function fileAt(id: string, path: string, signal: AbortSignal): Promise<{ size: number; mode: number; at: number; leadsTo: string } | null> {
  const answer = await ask(`/containers/${id}/archive?`, "HEAD", signal, { path }).catch((error) => { if (statusOf(error) === 404) return null; throw error; });
  if (!answer) return null;
  answer.resume();
  const { size, mode, mtime, linkTarget } = JSON.parse(Buffer.from(String(answer.headers["x-docker-container-path-stat"]), "base64").toString());
  return { size, mode, at: Date.parse(mtime), leadsTo: linkTarget };
}

/** The place itself, or the folder above it that has a plain name. */
function plainly(path: string): string {
  let plain = "";
  for (const name of path.split("/").slice(1)) {
    if (!PLAIN.test(name) || plain.length + name.length >= LONGEST) break;
    plain += `/${name}`;
  }
  return plain || "/";
}

/** Said in as few words as possible: a folder that is new as a whole, a folder with several new files in it, or the one file. */
function shorten(files: Place[], isNew: (path: string) => boolean): Place[] {
  const folders = new Map<string, Place[]>();
  for (const { path, at } of files) {
    let folder = up(path);
    for (let above = folder; above; above = up(above)) if (isNew(above)) folder = above;
    // SQLite keeps what is newest in files beside the real one.
    const file = { path: path.replace(/-(?:wal|shm|journal)$/, ""), at };
    folders.set(folder || file.path, [...(folders.get(folder || file.path) ?? []), file]);
  }
  return [...folders].map(([folder, inside]) => ({
    path: inside.every(({ path }) => path === inside[0].path) ? inside[0].path : folder, at: Math.max(...inside.map(({ at }) => at)),
  }));
}

async function lookInto(id: string, appName: string): Promise<Look> {
  const signal = AbortSignal.timeout(LOOK_MS);
  const { Created, State, Mounts } = await docker.getContainer(id).inspect({ abortSignal: signal });
  const made = Date.parse(Created), started = Date.parse(State.StartedAt);
  const known = works.get(appName) ?? 0;
  const isStart = (at: number, from: number, ms: number) => at >= from && at < (known >= from ? Math.min(known, from + ms) : from + ms);
  const { changes, all: whole } = await changesOf(id, signal);
  const kinds = new Map(changes.map(({ Path, Kind }) => [Path, Kind]));
  const folders = new Set<string>();
  for (const { Path } of changes) for (let folder = up(Path); folder && !folders.has(folder); folder = up(folder)) folders.add(folder);
  const mounts = Mounts.map(({ Destination }) => Destination);
  const wanted = changes.filter(({ Path, Kind }) => Kind !== DELETED && !folders.has(Path) && !NOISE.test(Path) && !mounts.some((mount) => isIn(Path, mount)));
  // If there are too many: some from everywhere.
  const chosen = wanted.filter((_, i) => i % Math.ceil(wanted.length / MOST_FILES) === 0);

  const times = new Map<string, number>();
  /** Photos and unpacked files can be older than the app. They came when their folder was changed, or the one above it. */
  const cameAt = async (path: string): Promise<number> => {
    for (let folder = up(path) || "/"; ; folder = up(folder) || "/") {
      if (!times.has(folder)) times.set(folder, (await fileAt(id, folder, signal))?.at ?? 0);
      if (times.get(folder)! >= made || folder === "/") return Math.max(times.get(folder)!, made);
    }
  };
  const files: Place[] = [];
  let early = false, all = whole && chosen.length === wanted.length;
  try {
    for (const { Path: path, Kind } of chosen) {
      const file = await fileAt(id, path, signal);
      // It is there, but Docker can't write down its name, and so doesn't find it by what it wrote.
      const isOdd = !file && path.includes("\ufffd");
      // Changed, but not written since: only its owner or its rights are new.
      if (!isOdd && (!file?.size || file.mode & NO_FILE || (file.at < made && Kind === CHANGED))) continue;
      const at = file && file.at >= made ? file.at : await cameAt(path);
      // Programs fill in their settings at every start, and that can take a while.
      if (path.startsWith("/etc/") && [made, started].some((from) => isStart(at, from, SETTINGS_MS))) continue;
      if (isStart(at, made, START_MS)) early = true;
      else files.push({ path, at });
    }
  } catch (error) {
    if (!files.length) throw error;
    all = false;
  }
  return {
    files, isNew: (folder) => kinds.get(folder) === ADDED, mounts, early, all,
    // Its image asked for storage there. Nobody gave it any, so Docker did, and a new container gets a new, empty one.
    nameless: Mounts.filter(({ Type, Name = "", Destination }) => Type === "volume" && /^[0-9a-f]{64}$/.test(Name) && !NOISE.test(Destination)).map(({ Destination }) => ({ path: Destination, at: Infinity })),
  };
}

const g = globalThis as unknown as { __switchyardLooks?: Map<string, Promise<Look>>; __switchyardStarted?: Map<string, number> };
const looks = (g.__switchyardLooks ??= new Map());
/** Since when somebody knows that an app works. */
const works = (g.__switchyardStarted ??= new Map());

/** It works, and whoever asked is told so now. What is written from here on is no part of its start anymore. */
export const startIsOver = (appName: string): void => void works.set(appName, Date.now());

function lookOnce(id: string, appName: string): Promise<Look> {
  const known = looks.get(id);
  if (known) return known;
  const look = lookInto(id, appName);
  looks.set(id, look);
  look.then(
    ({ files, nameless }) => setTimeout(() => looks.delete(id), files.length || nameless.length ? KEEP_MS : KEEP_NOTHING_MS).unref(),
    () => looks.delete(id),
  );
  return look;
}

/** Postgres and Mongo ask for more than the folder that Dokploy gives them. Nothing is saved in the rest. */
const isUnused = (kind: Service["kind"], path: string, mounts: string[]) => kind === "database" && (path === "/data/configdb" || mounts.some((mount) => mount !== path && isIn(mount, path)));

/** Each place once, the newest first. */
function sumOf(parts: readonly Part[]): Pick<Loss, "places" | "more"> {
  const found = new Map<string, number>();
  for (const { path, at } of parts.flatMap(({ places }) => places)) found.set(plainly(path), Math.max(at, found.get(plainly(path)) ?? 0));
  const newest = [...found].sort(([, a], [, b]) => (a === b ? 0 : b - a)).map(([path]) => path);
  return { places: newest.slice(0, 3), more: Math.max(0, newest.length - 3) };
}

/** "stop": also a restart. "deploy": whatever starts a new version of it, or the same one with other settings. "copy": what a copy of everything doesn't have. */
export type Change = "stop" | "deploy" | "remove" | "copy";

/** Docker compares all files of an app with its image, and other apps want to go on meanwhile. */
const AT_ONCE = 3;
export async function forSeveral<T, R>(apps: readonly T[], look: (app: T) => Promise<R>): Promise<R[]> {
  const found: R[] = [];
  for (let i = 0; i < apps.length; i += AT_ONCE) found.push(...await Promise.all(apps.slice(i, i + AT_ONCE).map(look)));
  return found;
}

/** `except`: folders that are taken along into their storage. */
export async function whatGetsLost(app: App, change: Change, except: readonly string[] = []): Promise<Loss> {
  const { kind, appName, serverId } = app;
  const keeps = keepsContainers(app);
  const loss: Loss = { state: "nothing", places: [], more: 0, early: false, parts: [] };
  if (keeps && change === "stop") return loss;
  if (serverId) return { ...loss, state: "unknown" };
  const owner = kind !== "compose" ? "com.docker.swarm.service.name" : keeps ? "com.docker.compose.project" : "com.docker.stack.namespace";
  const isKept = (path: string) => except.some((folder) => isIn(path, folder));
  let ids: string[] = [];
  const unknown = (): Loss => ({ ...loss, state: "unknown", parts: ids.map((id) => ({ id, places: [] })) });
  try {
    ids = (await listContainers(docker, { all: keeps, filters: { label: [`${owner}=${appName}`] } })).map(({ Id }) => Id);
    const looks = await Promise.all(ids.map((id) => lookOnce(id, appName).catch((error) => { if (statusOf(error) === 404) return null; throw error; })));
    const parts = looks.map((look, i): Part => ({ id: ids[i], places: !look ? [] : [
      // Compose hands its nameless volumes on to the new container, and the copies have them.
      ...((keeps && change === "deploy") || change === "copy" ? [] : look.nameless.filter(({ path }) => !isUnused(kind, path, look.mounts) && !isKept(path))),
      ...shorten(look.files.filter(({ path }) => !isKept(path)), (folder) => look.isNew(folder) && !except.some((kept) => isIn(kept, folder))),
    ] })).filter(({ places }) => places.length);
    if (!parts.length && looks.some((look) => look?.all === false)) return unknown();
    return { state: parts.length ? "something" : "nothing", early: looks.some((look) => look?.early), parts, ...sumOf(parts) };
  } catch (error) {
    console.warn("[loss]", error instanceof Error ? error.message : error);
    return unknown();
  }
}

/** Afterwards: how much of it. A new version that couldn't be built, for example, leaves everything as it was. */
export async function whatIsGone(app: App, loss: Loss): Promise<Loss> {
  const gone = await Promise.all(loss.parts.map(async ({ id }) => {
    try {
      const { Config } = await docker.getContainer(id).inspect();
      // The old copy may still finish what it does. Swarm knows already that it has to go.
      return !keepsContainers(app) && (await docker.getTask(Config.Labels["com.docker.swarm.task.id"]).inspect()).DesiredState !== "running";
    } catch {
      return true;
    }
  }));
  const parts = loss.parts.filter((_, i) => gone[i]);
  return { ...loss, state: parts.length ? loss.state : "nothing", parts, ...sumOf(parts) };
}
