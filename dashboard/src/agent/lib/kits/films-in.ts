/**
 * How the owner's own films get in: a folder of this computer, which is shown as
 * it is and never changed, or films from the browser, in pieces.
 */
import "server-only";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { cleanPath, dockerPath, folderProblem, nameFor } from "../assistant/folder-paths";
import { whyClosed } from "../assistant/folders";
import { ensureBox, ensureImage, ownContainer, removeBox, runInBox, type Box } from "../containers";
import { recordActivity } from "../core/activity";
import { actAs } from "../core/actor";
import { asOneAction } from "../core/grouping";
import { startJob, type JobHandle } from "../core/jobs";
import { Refusal } from "../core/route";
import type { Actor, Job } from "../core/types";
import { withSystemSession } from "../dokploy";
import { clearPreviousBox } from "./boxes";
import { KITS, TAKES, type FilmFolder } from "./catalogue";
import { lookForFilms } from "./films";
import { changeFilms, oneAtATime, start } from "./install";
import { isSilent } from "./reach";
import { changePart, partState, type Here } from "./state";

const LOOK = "switchyard-kit-look";
const UPLOAD = "switchyard-kit-upload";
const FILMS = "switchyard-films-media";
const MOST_FOLDERS = 12;
const GB = 1024 ** 3;
const START_MS = 3 * 60_000;
const target = { kind: "kit", id: "home", name: KITS.home.name } as const;

function ours(): Here & { composeId: string } {
  const state = partState("films");
  if (state?.where !== "here" || state.state !== "ready" || !state.composeId) throw new Refusal("That only works with the films that Switchyard set up. Set them up under Kits first.", 409);
  return state as Here & { composeId: string };
}

async function besideFilms<T>(name: typeof LOOK | typeof UPLOAD, more: Partial<Box>, question: object, bytes: Buffer = Buffer.alloc(0), signal?: AbortSignal): Promise<T> {
  await clearPreviousBox(name);
  const image = (await ownContainer())?.image ?? "node:22-alpine";
  await ensureImage(image, undefined, signal);
  await ensureBox({ name, image, networks: ["none"], entrypoint: ["tail", "-f", "/dev/null"], user: "0:0", workdir: "/", readOnly: true, init: true, memoryMb: 256, pids: 64, stopSeconds: 1, ...more });
  const program = await readFile(path.join(/*turbopackIgnore: true*/ process.cwd(), "door", "films.mjs"), "utf8");
  const { out, err } = await runInBox(name, ["node", "--input-type=module", "-e", program], { input: Buffer.concat([Buffer.from(`${JSON.stringify(question)}\n`), bytes]), signal });
  if (!out.trim()) throw new Error(`The films box: ${err.trim().split("\n").at(-1)?.slice(0, 200)}`);
  const { problem, ...answer } = JSON.parse(out) as T & { problem?: string };
  if (problem) throw new Refusal(problem);
  return answer as T;
}

// ---- a folder of this computer ------------------------------------------------------------------------------------

/** False: nobody could tell it. A server that has just started answers once, goes away again, and is there for good some seconds later. */
async function lookWhenThere(signal: AbortSignal): Promise<boolean> {
  for (const end = Date.now() + START_MS; ; await pause(1000, undefined, { signal })) {
    try {
      await lookForFilms();
      return true;
    } catch (error) {
      if (isSilent(error) && Date.now() < end) continue;
      console.warn("[kits] looking for films:", error instanceof Error ? error.message : error);
      return false;
    }
  }
}

/** Jellyfin begins anew with these folders. If it can't, the old ones stay. Says whether it looks for films now. */
async function show(folders: FilmFolder[], { signal, progress }: JobHandle): Promise<boolean> {
  const { composeId, screens, folders: before } = ours();
  progress(null, "starting Jellyfin again");
  try {
    await changeFilms(composeId, folders, screens !== null);
    await start("films", composeId, signal);
  } catch (error) {
    await changeFilms(composeId, before, screens !== null);
    await start("films", composeId);
    signal.throwIfAborted();
    throw error;
  }
  changePart("films", { folders });
  progress(null, "waiting until it answers");
  return lookWhenThere(signal);
}

function atHome(title: string, work: (job: JobHandle) => Promise<string>, by: Actor): Job {
  oneAtATime("home");
  return startJob({ kind: "kit", subject: "home", title }, (job) => withSystemSession(() => actAs(by, () => work(job))));
}

export function addFilmFolder(words: string, by: Actor): Job {
  const { folders } = ours();
  const clean = cleanPath(words);
  const problem = folderProblem(clean);
  if (problem) throw new Refusal(problem);
  if (folders.some((one) => one.path === clean)) throw new Refusal("Its films are in the list already.");
  if (folders.length >= MOST_FOLDERS) throw new Refusal(`At most ${MOST_FOLDERS} folders can be shown. Take one away first.`);
  const folder: FilmFolder = { name: nameFor(clean, folders.map(({ name }) => name)), path: clean };
  return atHome(`Adding the films in ${folder.name}`, async (job) => {
    job.progress(null, "looking into the folder");
    const { films, more } = await besideFilms<{ films: number; more: boolean }>(LOOK, {
      folders: [{ from: dockerPath(clean), at: "/look", write: false }], capabilities: ["DAC_READ_SEARCH"],
    }, { do: "look", root: "/look" }, undefined, job.signal).catch((error) => { job.signal.throwIfAborted(); throw error instanceof Refusal ? error : whyClosed(error, clean); }).finally(() => removeBox(LOOK));
    const { value: looks } = await asOneAction({ actor: by, action: "kit.folder", title: `Added the films in ${clean}`, target }, () => show([...folders, folder], job));
    if (!films) return `${folder.name} is empty so far. New films in it appear by themselves`;
    return `${more ? "More than " : ""}${films} ${films === 1 ? "film" : "films"} found. ${looks ? "They appear within a few minutes" : "Jellyfin looks for new ones twice a day"}`;
  }, by);
}

/** The folder and its films stay where they are. */
export function dropFilmFolder(name: string, by: Actor): Job {
  const { folders } = ours();
  const gone = folders.find((one) => one.name === name);
  if (!gone) throw new Refusal("This folder isn't in the list anymore.", 404);
  return atHome(`Taking ${name} out of the films`, async (job) => {
    await asOneAction({ actor: by, action: "kit.folder", title: `Took the folder ${gone.path} out of the films`, target }, () => show(folders.filter((one) => one !== gone), job));
    return `${name} is no longer shown. Its films are still on this computer`;
  }, by);
}

// ---- films from the browser ---------------------------------------------------------------------------------------

/** "Film (2020).en.srt" belongs to "Film (2020).mkv". */
const SUBTITLE = /(\.[a-z]{2,3})?\.(srt|ass|ssa|vtt)$/i;
const REST_MS = 10 * 60_000;

const g = globalThis as unknown as { __switchyardFilmsIn?: NodeJS.Timeout };

/** One folder for each film, with the film's name: that is how Jellyfin finds out best which one it is. */
export function placeFor(name: string): { folder: string; file: string } {
  const file = name.normalize("NFC").split(/[/\\]/).at(-1)!.replace(/[\p{C}:*?"<>|]/gu, " ").replace(/\s+/g, " ").trim().replace(/^\.+/, "");
  const ending = TAKES.films.exec(file);
  if (!ending || !ending.index) throw new Refusal(`${file.slice(0, 80) || "This"} isn't a film. Films end in .mp4, .mkv, .mov or something like it.`);
  if (Buffer.byteLength(file) > 200) throw new Refusal("The name of this file is too long. Make it shorter first.");
  const folder = file.replace(SUBTITLE.test(file) ? SUBTITLE : TAKES.films, "").trim();
  // Below the folders of this computer, nobody would see it.
  return { folder: ours().folders.some((one) => one.name.toLowerCase() === folder.toLowerCase()) ? `${folder} film` : folder, file };
}

/** Without bytes: asks how much is there already. */
export async function takePiece({ name, size, at }: { name: string; size: number; at: number }, bytes: Buffer, by: Actor): Promise<{ at: number; done: boolean }> {
  ours();
  const place = placeFor(name);
  if (!Number.isSafeInteger(size) || size <= 0 || size > 500 * GB || !Number.isSafeInteger(at) || at < 0) throw new Refusal("This file is empty.");
  clearTimeout(g.__switchyardFilmsIn);
  g.__switchyardFilmsIn = setTimeout(() => void closeUpload(), REST_MS).unref();
  const answer = await besideFilms<{ at: number; done: boolean }>(UPLOAD, { volumes: { [FILMS]: "/films" } }, { do: "piece", root: "/films", ...place, size, at }, bytes);
  if (answer.done && bytes.length) {
    recordActivity({ actor: by, action: "kit.film", title: `Added the film ${place.file}`, target, result: "done" });
    void lookForFilms().catch(() => {});
  }
  return answer;
}

/** While it is there, nobody can throw the films away. */
export async function closeUpload(): Promise<void> {
  clearTimeout(g.__switchyardFilmsIn);
  await clearPreviousBox(UPLOAD);
  await removeBox(UPLOAD);
}
