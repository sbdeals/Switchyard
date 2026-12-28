/**
 * Beside the films, in a box without a network. One line of JSON comes in, and
 * for "piece" the bytes after it. One line of JSON goes out.
 *
 *   look   {root}                          → {films, more}   how many there are in a folder of the owner
 *   piece  {root, folder, file, size, at}  → {at, done}      puts the bytes behind those that are there
 *
 * `at` says how much is there now, so whoever sends it can go on from there
 * whatever went wrong before. {problem} is a sentence for the owner.
 */
import { appendFileSync, mkdirSync, readdirSync, renameSync, rmSync, statfsSync, statSync } from "node:fs";
import path from "node:path";

const FILM = /\.(mp4|m4v|mkv|avi|mov|webm|wmv|mpe?g|m?2?ts|flv|ogv|3gp)$/i;
const GB = 1024 ** 3;
const inGb = (bytes) => `${(bytes / GB).toFixed(1)} GB`;
const about = (file) => { try { return statSync(file); } catch { return null; } };

function look({ root }) {
  if (!about(root)?.isDirectory()) return { problem: "That is a file. Choose the folder it is in." };
  const end = Date.now() + 10_000;
  const folders = [root];
  let films = 0;
  while (folders.length) {
    if (Date.now() > end) return { films, more: true };
    const folder = folders.pop();
    let entries = [];
    // One that nobody may read doesn't hide the others.
    try { entries = readdirSync(folder, { withFileTypes: true }); } catch { /* next */ }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isDirectory()) folders.push(path.join(folder, entry.name));
      else if (FILM.test(entry.name)) films += 1;
    }
  }
  return { films, more: false };
}

/** Pieces wait where Jellyfin doesn't look. */
const HIDDEN = ".coming";
const FORGOTTEN_MS = 2 * 24 * 3600_000;

function piece({ root, folder, file, size, at }, bytes) {
  const coming = path.join(root, HIDDEN);
  const part = path.join(coming, `${file}.${size}`);
  const target = path.join(root, folder, file);
  const there = about(target);
  if (there) return there.size === size ? { at: size, done: true } : { problem: `There is another film called ${file} already. Give this one another name first.` };
  mkdirSync(coming, { recursive: true });
  const have = about(part)?.size ?? 0;
  if (!bytes.length) {
    for (const name of readdirSync(coming)) {
      const old = path.join(coming, name);
      if (old !== part && Date.now() - about(old).mtimeMs > FORGOTTEN_MS) rmSync(old);
    }
    const { bavail, bsize } = statfsSync(root);
    // A full disk stops every app.
    if (bavail * bsize < size - have + GB) return { problem: `This film needs ${inGb(size - have)} of disk space, and only ${inGb(bavail * bsize)} are free.` };
    return { at: have, done: false };
  }
  if (at !== have) return { at: have, done: false };
  if (have + bytes.length > size) {
    rmSync(part, { force: true });
    return { problem: "This film was changed while it was on its way. Choose it again." };
  }
  appendFileSync(part, bytes, { mode: 0o644, flush: true });
  if (have + bytes.length < size) return { at: have + bytes.length, done: false };
  mkdirSync(path.join(root, folder), { recursive: true });
  renameSync(part, target);
  return { at: size, done: true };
}

const parts = [];
for await (const part of process.stdin) parts.push(part);
const input = Buffer.concat(parts);
const end = input.indexOf(10);
const question = JSON.parse(input.subarray(0, end).toString());
process.stdout.write(`${JSON.stringify({ look, piece }[question.do](question, input.subarray(end + 1)))}\n`);
