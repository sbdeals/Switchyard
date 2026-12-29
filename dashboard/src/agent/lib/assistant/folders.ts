/**
 * The owner's folders that are open for the assistant.
 *
 * They are never given to the assistant's own computer. A box without a network
 * sees them (door/folder.mjs), and Switchyard's tools ask that box, so every
 * file that is read is written down, and a change waits for the owner's OK.
 */
import "server-only";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { zoneOfOwner } from "../backup/words";
import { ensureBox, ensureImage, ownContainer, removeBox, runInBox, stopBox, type Box } from "../containers";
import { recordActivity } from "../core/activity";
import { currentActor } from "../core/actor";
import { Refusal } from "../core/route";
import { changeSettings, getSettings } from "../core/settings";
import type { OpenFolder } from "../core/types";
import { redactErrorMessage } from "../error-redaction";
import { cleanPath, dockerPath, folderProblem, nameFor, placeIn } from "./folder-paths";

const BOX = "switchyard-folders";
const LOOK = "switchyard-look";
const MOST_FOLDERS = 12;
const MB = 1024 * 1024;
/** Before the others in the list to choose from. */
const USUAL = ["documents", "downloads", "desktop", "pictures", "photos", "music", "videos", "movies", "films", "media", "shared", "nas"];
const CLUTTER = new Set(["public", "templates", "default", "all users", "default user", "node_modules", "go", "snap", "lost+found", "library", "appdata", "applications"]);

const g = globalThis as unknown as { __switchyardFolders?: { last: Promise<unknown> } };
const shared = (g.__switchyardFolders ??= { last: Promise.resolve() });

/** One after the other: two changes at the same time would each forget the other's folder. */
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const next = shared.last.then(work, work);
  shared.last = next.catch(() => {});
  return next;
}

const program = () => readFile(path.join(/*turbopackIgnore: true*/ process.cwd(), "door", "folder.mjs"), "utf8");

async function boxOf(name: string, folders: Box["folders"], more: Partial<Box> = {}): Promise<Box> {
  const image = (await ownContainer())?.image ?? "node:22-alpine";
  await ensureImage(image);
  return {
    name, image, folders, networks: ["none"], entrypoint: ["tail", "-f", "/dev/null"], user: "65534:65534", workdir: "/",
    readOnly: true, init: true, memoryMb: 512, pids: 64, stopSeconds: 1, ...more,
  };
}

async function show(folders: readonly OpenFolder[]): Promise<void> {
  if (!folders.length) return removeBox(BOX);
  await ensureBox(await boxOf(BOX, folders.map((folder) => ({ from: dockerPath(folder.path), at: `/folders/${folder.name}`, write: folder.write }))));
}

export function whyClosed(error: unknown, where: string): Refusal {
  const text = error instanceof Error ? error.message : String(error);
  if (/source path does not exist|no such file/i.test(text)) return new Refusal(`There is no folder ${where} on this computer. Check how it is written. If it is on a disk of its own, that disk has to be plugged in.`);
  if (/not shared|mounts denied|file sharing/i.test(text)) return new Refusal("Docker may not see this folder yet. In Docker Desktop, open Settings, Resources, File sharing, and add it there.");
  return new Refusal(`This folder couldn't be opened: ${redactErrorMessage(error, "Docker gave no reason.")}`);
}

interface Asked<T> { answer: T; body: Buffer }

async function ask<T>(
  { uid, gid }: Pick<OpenFolder, "uid" | "gid">, question: Record<string, unknown>,
  { content = Buffer.alloc(0), most = 4 * MB, signal, box = BOX }: { content?: Buffer; most?: number; signal?: AbortSignal; box?: string } = {},
): Promise<Asked<T>> {
  const input = Buffer.concat([Buffer.from(`${JSON.stringify(question)}\n`), content]);
  const { bytes, err, code } = await runInBox(box, ["node", "--input-type=module", "-e", await program()], { user: `${uid}:${gid}`, input, signal, most: most + MB });
  const end = bytes.indexOf(10);
  if (end < 0) throw new Error(`The program that looks into it ended (${code}). ${err.trim().split("\n").at(-1)?.slice(0, 200) ?? ""}`);
  const answer = JSON.parse(bytes.subarray(0, end).toString()) as T & { problem?: string };
  if (answer.problem) throw new Refusal(answer.problem);
  return { answer, body: bytes.subarray(end + 1) };
}

export const openFolders = (): OpenFolder[] => getSettings("assistant").folders;

/** Opens a folder, or changes what may be done in one that is open. */
export function openFolder(where: string, write: boolean): Promise<OpenFolder> {
  return inTurn(async () => {
    const clean = cleanPath(where);
    const problem = folderProblem(clean);
    if (problem) throw new Refusal(problem);
    const before = openFolders();
    const known = before.find((folder) => folder.path === clean);
    if (known?.write === write) return known;
    if (!known && before.length >= MOST_FOLDERS) throw new Refusal(`At most ${MOST_FOLDERS} folders can be open. Close one first.`);
    const folder: OpenFolder = known ? { ...known, write } : { name: nameFor(clean, before.map(({ name }) => name)), path: clean, write, uid: 65534, gid: 65534 };
    const after = known ? before.map((one) => (one === known ? folder : one)) : [...before, folder];
    try { await show(after); } catch (error) { throw whyClosed(error, clean); }
    if (!known) {
      const { answer } = await ask<{ folder: boolean; uid: number; gid: number }>({ uid: 0, gid: 0 }, { do: "about", path: folder.name })
        .catch(async (error) => { await show(before); throw error; });
      if (!answer.folder) {
        await show(before);
        throw new Refusal(`${clean} is a file. Open the folder it is in.`);
      }
      Object.assign(folder, { uid: answer.uid, gid: answer.gid });
    }
    changeSettings("assistant", { folders: after });
    note(write ? `Opened the folder ${folder.name} for reading and changing` : `Opened the folder ${folder.name} for reading`, folder);
    return folder;
  });
}

export function closeFolder(name: string): Promise<void> {
  return inTurn(async () => {
    const before = openFolders();
    const folder = before.find((one) => one.name === name);
    if (!folder) return;
    const after = before.filter((one) => one !== folder);
    // First what counts, then the box: a box that can't be changed must not keep a folder open.
    changeSettings("assistant", { folders: after });
    await show(after).catch(() => removeBox(BOX));
    note(`Closed the folder ${folder.name}`, folder);
  });
}

/** Nobody looks into the folders while the assistant is asleep. */
export const restFolders = (): Promise<void> => inTurn(() => stopBox(BOX));

/** All of them, because there is nobody any more for whom they would be open. */
export const closeFolders = (): Promise<void> => inTurn(async () => {
  changeSettings("assistant", { folders: [] });
  for (const box of [BOX, LOOK]) await removeBox(box);
});

/** What the assistant itself does is written down by the gateway. */
function note(title: string, folder: OpenFolder): void {
  const actor = currentActor();
  if (actor?.kind === "owner") recordActivity({ actor, action: "folder.door", title, detail: folder.path, target: { kind: "computer", id: folder.path, name: folder.name }, result: "done" });
}

/** Folders of this computer to choose from. Only for the owner's eyes. */
export async function suggestFolders(): Promise<string[]> {
  return inTurn(async () => {
    try {
      await ensureBox(await boxOf(LOOK, [{ from: "/", at: "/folders", write: false }], { capabilities: ["DAC_READ_SEARCH"] }));
      const { answer } = await ask<{ folders: string[] }>({ uid: 0, gid: 0 }, { do: "suggest" }, { box: LOOK });
      const paths = answer.folders.map((one) => cleanPath(`/${one}`.replace(/^\/host_mnt\/Users\//, "/Users/").replace(/^\/run\/desktop\/mnt\/host\/([a-z])\//, "$1:/")));
      const last = (one: string) => one.split(/[\\/]/).at(-1)!.toLowerCase();
      const rank = (one: string) => (USUAL.indexOf(last(one)) + 1) || USUAL.length + 1;
      const open = new Set(openFolders().map((folder) => folder.path));
      return [...new Set(paths)].filter((one) => !folderProblem(one) && !CLUTTER.has(last(one)) && !open.has(one))
        .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)).slice(0, 12);
    } catch (error) {
      console.warn("[assistant] folders to choose from:", redactErrorMessage(error, "none"));
      return [];
    } finally {
      await removeBox(LOOK).catch(() => {});
    }
  });
}

// ---- in the folders -----------------------------------------------------------------------------------------------

export interface Entry { name: string; folder: boolean; size: number; at: number }
export interface Hit { path: string; size: number; at: number; line?: string }
/** `hidden`: how many files and folders in it stay closed. */
export interface FileState { path: string; kind: "file" | "folder" | null; files: number; hidden: number; size: number; at: number; mark: string }

/** Which folder and what in it. The sentences are for the AI. */
export function meant(words: string): { folder: OpenFolder; path: string } {
  const folders = openFolders();
  if (!folders.length) throw new Refusal("None of the owner's folders is open. Ask for one with ask_for_access and its full path on the owner's computer. If you don't know where it is, ask the owner.");
  const place = placeIn(words, folders);
  if (!place) throw new Refusal(`"${words}" is not in an open folder. Open: ${folders.map(({ name, path: at }) => `${name} (${at})`).join(", ")}. For another one use ask_for_access.`);
  return place;
}

async function inFolder<T>(words: string, question: (at: string) => Record<string, unknown>, options?: Parameters<typeof ask>[2]): Promise<Asked<T> & { path: string }> {
  const { folder, path: at } = meant(words);
  await inTurn(() => ready(folder));
  return { ...await ask<T>(folder, question(at), options), path: at };
}

/** One disk that isn't plugged in must not close the other folders. */
async function ready(needed: OpenFolder): Promise<void> {
  const all = openFolders();
  try {
    await show(all);
  } catch (error) {
    const missing = all.filter((folder) => (error instanceof Error ? error.message : "").includes(dockerPath(folder.path)));
    if (!missing.length || missing.some((folder) => folder.name === needed.name)) throw whyClosed(error, needed.path);
    await show(all.filter((folder) => !missing.includes(folder))).catch((again) => { throw whyClosed(again, needed.path); });
  }
}

export async function lookInto(words: string): Promise<{ path: string; total: number; hidden: number; entries: Entry[] }> {
  const { answer, path: at } = await inFolder<{ total: number; hidden: number; entries: Entry[] }>(words, (path) => ({ do: "list", path }));
  return { ...answer, path: at };
}

export async function findFiles(words: string, within: string | undefined, signal: AbortSignal): Promise<{ hits: Hit[]; total: number; unread: number; complete: boolean }> {
  const places = within ? [meant(within)] : openFolders().length ? openFolders().map((folder) => ({ folder, path: folder.name })) : [meant("")];
  const found = [];
  // Each folder with the rights of the person it belongs to.
  for (const place of places) found.push((await inFolder<{ hits: Hit[]; total: number; unread: number; complete: boolean }>(place.path, (path) => ({ do: "find", in: [path], words }), { signal })).answer);
  return {
    hits: found.flatMap(({ hits }) => hits), total: found.reduce((sum, one) => sum + one.total, 0),
    unread: found.reduce((sum, one) => sum + one.unread, 0), complete: found.every(({ complete }) => complete),
  };
}

export async function readBytes(words: string, most: number, signal?: AbortSignal): Promise<{ path: string; size: number; at: number; mark: string; bytes: Buffer }> {
  const { answer, body, path: at } = await inFolder<{ size: number; at: number; mark: string }>(words, (path) => ({ do: "read", path, most }), { most, signal });
  return { ...answer, path: at, bytes: body };
}

/** Check proposed changes before asking the owner. The folder program repeats the check at execution. */
export async function stateOf(words: readonly string[], change?: "write" | "move"): Promise<FileState[]> {
  const states: FileState[] = [];
  const places = words.map(meant);
  for (const folder of new Set(places.map((place) => place.folder))) {
    await inTurn(() => ready(folder));
    const mine = places.filter((place) => place.folder === folder).map(({ path: at }) => at);
    states.push(...(await ask<{ states: FileState[] }>(folder, { do: "state", paths: mine, change })).answer.states);
  }
  return places.map(({ path: at }) => states.find((state) => state.path === at) ?? { path: at, kind: null, files: 0, hidden: 0, size: 0, at: 0, mark: "" });
}

/** `replaces`: the mark of the file that is there now. Its old version goes into the trash. */
export async function writeFile(words: string, content: Buffer, replaces?: string): Promise<{ path: string; old: string | null }> {
  const { answer, path: at } = await inFolder<{ old: string | null }>(words, (path) => ({ do: "write", path, zone: zoneOfOwner(), ...(replaces === undefined ? {} : { replaces }) }), { content });
  return { path: at, old: answer.old };
}

export async function tidyUp(move: Record<string, string>, trash: readonly string[]): Promise<{ moved: number; trashed: number; trash: string[] }> {
  const places = [...Object.keys(move), ...trash].map(meant);
  for (const folder of new Set([...places, ...Object.values(move).map(meant)].map((place) => place.folder))) await inTurn(() => ready(folder));
  const question = { do: "tidy", move: Object.fromEntries(Object.entries(move).map(([from, to]) => [meant(from).path, meant(to).path])), trash: trash.map((one) => meant(one).path), zone: zoneOfOwner() };
  return (await ask<{ moved: number; trashed: number; trash: string[] }>(places[0].folder, question)).answer;
}

/** A file or a folder with everything in it that isn't hidden, as an archive. */
export async function packed(words: string, most: number, signal?: AbortSignal): Promise<{ name: string; archive: Buffer }> {
  const { answer, body } = await inFolder<{ name: string }>(words, (path) => ({ do: "pack", path }), { most, signal });
  return { name: answer.name, archive: body };
}
