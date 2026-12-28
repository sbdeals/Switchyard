/**
 * Files that the owner adds to a conversation. In the message stands only their
 * name, and with it the assistant finds them here. They stay for two weeks.
 */
import "server-only";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Refusal } from "../core/route";
import { dataDir } from "../core/data-dir";

export const MOST_ADDED = 40 * 1024 * 1024;
const KEEP_MS = 14 * 24 * 60 * 60_000;

const folder = () => path.join(/*turbopackIgnore: true*/ dataDir(), "added");
const attachment = (name: string) => path.join(/*turbopackIgnore: true*/ folder(), name);
const names = () => readdir(/*turbopackIgnore: true*/ folder()).catch(() => []);
/** "Power Bill.PDF" and "power-bill.pdf" are the same to somebody who types it. */
const plain = (name: string) => name.toLowerCase().normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, "-");

/** Only the name, without anything that means something in a path or in the line of a message. */
function nameFrom(words: string): { stem: string; ending: string } {
  const name = words.split(/[\\/]/).at(-1)!.replace(/[\u0000-\u001f\u007f<>:"|?*[\]]+/g, "-").replace(/\s+/g, " ").replace(/^[.\s-]+/, "").trim();
  const ending = /\.[a-z0-9]{1,8}$/i.exec(name)?.[0] ?? "";
  return { stem: name.slice(0, name.length - ending.length).slice(0, 100) || "file", ending };
}

/** Keeps it, and gives the name to call it by. That is another one if there is a different file of this name already. */
export async function addFile(words: string, bytes: Buffer): Promise<{ name: string; size: number }> {
  if (!bytes.length) throw new Refusal("This file is empty.");
  if (bytes.length > MOST_ADDED) throw new Refusal("This file is too big. It can have 40 MB at most.");
  await mkdir(folder(), { recursive: true, mode: 0o700 });
  const { stem, ending } = nameFrom(words);
  const taken = new Map((await names()).map((name) => [plain(name), name]));
  for (let i = 1; ; i += 1) {
    const name = `${stem}${i > 1 ? ` ${i}` : ""}${ending}`;
    const there = taken.get(plain(name));
    if (there && !(await readFile(attachment(there))).equals(bytes)) continue;
    const kept = there ?? name;
    await writeFile(attachment(kept), bytes, { mode: 0o600 });
    return { name: kept, size: bytes.length };
  }
}

/** The clock of the assistant's tasks calls this all the time. */
export async function forgetOldFiles(): Promise<void> {
  for (const name of await names()) {
    const file = attachment(name);
    if (Date.now() - (await stat(file)).mtimeMs > KEEP_MS) await rm(file);
  }
}

/** What was added to a conversation that is deleted now, and when it last came with a message. Whoever has added the same file again after that still wants it. */
export async function forgetFiles(files: ReadonlyMap<string, number>): Promise<void> {
  const there = await names();
  for (const [words, at] of files) {
    const name = there.find((one) => plain(one) === plain(words));
    if (name && (await stat(attachment(name))).mtimeMs <= at) await rm(attachment(name));
  }
}

/** All of them. */
export const forgetAdded = (): Promise<void> => rm(folder(), { recursive: true, force: true });

/** The one that was added under this name, in the same form as a file from an open folder. Null: there is none. */
export async function addedFile(words: string): Promise<{ name: string; path: string; size: number; at: number; mark: string; bytes: Buffer } | null> {
  const name = (await names()).find((one) => plain(one) === plain(words.trim()));
  if (!name) return null;
  const file = attachment(name);
  const [bytes, { mtimeMs }] = await Promise.all([readFile(file), stat(file)]);
  return { name, path: name, size: bytes.length, at: mtimeMs, mark: createHash("sha256").update(bytes).digest("hex"), bytes };
}

/** For the assistant, when nothing of this name is there (anymore). */
export const notAdded = (words: string): Refusal =>
  new Refusal(`There is no added file "${words.slice(0, 100)}". They are only kept for two weeks. The owner can add it to the conversation with the paper clip, or say in which of the open folders it is.`);
