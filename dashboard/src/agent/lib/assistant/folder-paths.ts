/** Which folders of this computer may be opened for the assistant, and what the owner means by a path. */
import path from "node:path";
import { getSettings } from "../core/settings";
import type { OpenFolder } from "../core/types";

const SYSTEM = new Set([
  "bin", "boot", "cores", "dev", "etc", "lib", "lib32", "lib64", "libx32", "lost+found", "private", "proc", "run", "sbin", "snap", "sys", "usr", "var",
  "applications", "library", "system", "$recycle.bin", "perflogs", "program files", "program files (x86)", "programdata", "recovery", "system volume information", "windows",
]);
/** Everything a person has is in here, also the passwords that other programs keep. */
const PEOPLE = new Set(["home", "users"]);
const PROGRAMS = new Set(["library", "appdata", "application data", "snap"]);
/** Disks are found in here. One of them is fine, all of them aren't. */
const DISKS = new Set(["mnt", "media", "volumes", "opt"]);
/** What each of them is called. */
const BACKUP = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ$/;

const drive = (words: string) => /^([a-z]):(?:[\\/]|$)/i.exec(words)?.[1];

/** "C:/Users/Sam/" is C:\Users\Sam, and "/home//sam/" is /home/sam. */
export function cleanPath(words: string): string {
  const text = words.trim().replace(/^(["'])(.*)\1$/, "$2");
  if (drive(text)) return `${drive(text)!.toUpperCase()}:\\${text.slice(2).split(/[\\/]+/).filter(Boolean).join("\\")}`;
  return text.startsWith("/") ? path.posix.normalize(text).replace(/(.)\/+$/, "$1") : text;
}

const partsOf = (clean: string) => (drive(clean) ? clean.slice(3).split("\\") : clean.slice(1).split("/")).filter(Boolean);

/** Whether one is the other, or lies in it. Many disks don't tell capital letters apart. */
export function overlap(a: string, b: string): boolean {
  const [short, long] = [a, b].map((clean) => [drive(clean) ?? "", ...partsOf(clean)].map((part) => part.replace(/\p{Cf}/gu, "").normalize().toLowerCase()))
    .sort((one, other) => one.length - other.length);
  return short.every((part, i) => part === long[i]);
}

/** Why this folder stays closed, in the owner's words. Null: it can be opened. */
export function folderProblem(clean: string): string | null {
  if (!drive(clean) && !clean.startsWith("/")) return "Write the whole path, such as /home/sam/Documents.";
  // An old Mac disk skips letters that nobody can see, so they mustn't hide anything here.
  let parts = partsOf(clean.replace(/\p{Cf}/gu, ""));
  if (parts.some((part) => part === "..")) return "Write the whole path, such as /home/sam/Documents.";
  if (parts.some((part) => part.startsWith("."))) return "Hidden folders hold keys and settings, so they stay closed.";
  // Windows disks, seen from the Linux inside of Windows.
  const inWindows = parts[0]?.toLowerCase() === "mnt" && /^[a-z]$/i.test(parts[1] ?? "");
  if (inWindows) parts = parts.slice(2);
  if ((inWindows || drive(clean)) && parts.some((part) => /~\d/.test(part))) return "A name like DOCUME~1 is only the short name of a folder. Write the whole one.";
  if (!parts.length) return "That is the whole disk. Choose a folder on it.";
  const [top, , third] = parts.map((part) => part.toLowerCase());
  if (SYSTEM.has(top)) return "This folder belongs to the system, so it stays closed.";
  const person = PEOPLE.has(top) ? 2 : top === "root" ? 1 : 0;
  if (person && parts.length <= person) return "All of your programs keep their passwords in there. Choose a folder in it, such as Documents.";
  if (person === 2 && PROGRAMS.has(third)) return "Programs keep their passwords in there, so it stays closed.";
  if (DISKS.has(top) && parts.length === 1) return "Choose a folder in there.";
  const { folder: backups } = getSettings("backup");
  if (backups && overlap(clean, backups)) return `Your backups are in ${backups}, with all of your passwords in them, so this folder stays closed. Choose another one.`;
  if (parts.some((part) => BACKUP.test(part))) return "This is a backup that Switchyard made, with all of your passwords in it, so it stays closed.";
  return null;
}

/** Where Docker finds it. On Windows, Docker sees the disks at a place of its own. */
export function dockerPath(clean: string): string {
  const letter = drive(clean);
  return letter ? `/run/desktop/mnt/host/${letter.toLowerCase()}/${partsOf(clean).join("/")}` : clean;
}

/** "Documents", or "Documents 2" if there is one already. */
export function nameFor(clean: string, taken: readonly string[]): string {
  const base = partsOf(clean).at(-1)!;
  const used = new Set(taken.map((name) => name.toLowerCase()));
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base} ${n}`;
    if (!used.has(name.toLowerCase())) return name;
  }
}

/**
 * The folder that is meant, and the path in it, starting with the folder's name.
 * "Documents/2026", "/home/sam/Documents/2026" and, if only one folder is open,
 * "2026" are the same place.
 */
export function placeIn(words: string, folders: readonly OpenFolder[]): { folder: OpenFolder; path: string } | null {
  const clean = cleanPath(words.replace(/^(?:\.\/|\/?folders\/)/, ""));
  const byLength = [...folders].sort((a, b) => b.path.length - a.path.length);
  for (const folder of byLength) {
    const [whole, wanted] = [partsOf(folder.path), partsOf(clean)];
    const isWhole = (clean.startsWith("/") || drive(clean)) && drive(clean)?.toLowerCase() === drive(folder.path)?.toLowerCase();
    if (isWhole && whole.every((part, i) => part === wanted[i])) return { folder, path: [folder.name, ...wanted.slice(whole.length)].join("/") };
  }
  const [first, ...rest] = clean.split(/[\\/]+/).filter(Boolean);
  const named = folders.find(({ name }) => name.toLowerCase() === first?.toLowerCase());
  if (named) return { folder: named, path: [named.name, ...rest].join("/") };
  if (folders.length !== 1 || clean.startsWith("/") || drive(clean) || !first) return null;
  return { folder: folders[0], path: [folders[0].name, first, ...rest].join("/") };
}
