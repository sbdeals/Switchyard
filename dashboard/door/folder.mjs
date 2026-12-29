/**
 * Works in the folders that the owner opened for the assistant.
 *
 * Runs in a box of its own that has no network and sees nothing but these
 * folders, as the person the folder belongs to, once for each question:
 * a line of JSON comes in (and after it the content of a file), a line of JSON
 * goes out (and after it the content). Nothing is ever erased: what is replaced
 * or thrown away goes into a trash folder beside it and stays there for a month.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = realpathSync(process.env.FOLDERS || "/folders");
const TRASH = ".switchyard-trash";
/** A day more than promised: what is in the trash is named after the owner's clock, and that can be half a day behind. */
const KEEP_MS = 31 * 86_400_000;
const PAPERS = /\.(pdf|docx?|xlsx?|pptx?|od[tsp]|pages|numbers|key|rtf)$/i;
const NEVER_TEXT = /\.(jpe?g|png|gif|webp|heic|tiff?|mp[34]|m4[av]|mov|avi|mkv|wav|flac|zip|gz|7z|rar|iso|dmg|exe|msi|psd|raw|cr2|nef|sqlite|db)$/i;
const MOST_ENTRIES = 300;
const MOST_HITS = 60;
const MOST_TEXT = 2_000_000;
const PATIENCE_MS = 20_000;

/** A sentence that can be passed on as it is. */
class Problem extends Error {}
const fail = (text) => { throw new Problem(text); };

const nameOf = (full) => path.relative(ROOT, full);
const isInside = (full) => full !== ROOT && full.startsWith(`${ROOT}${path.sep}`);
const lstat = (full) => { try { return lstatSync(full); } catch (error) { if (error.code === "ENOENT" || error.code === "ENOTDIR") return null; throw error; } };

/** Also with a letter in front of the dot that nobody can see: an old Mac disk skips it, and opens .env all the same. */
const isHidden = (name) => /^\p{Cf}*\./u.test(name);
/** Programs keep passwords and keys in what is hidden. Only our own trash is open. */
const isClosed = (name) => isHidden(name) && name !== TRASH;
/** All passwords are in Switchyard's backups. They are known by what is in them, because they may lie anywhere and be called anything. */
const isBackup = (folder) => {
  try {
    return lstat(path.join(folder, ".switchyard"))?.isFile() || ["restore.sh", "parts.tsv"].every((name) => lstat(path.join(folder, name)));
  } catch { return false; }
};
const staysClosed = (folder, one) => isClosed(one.name) || (one.isDirectory() && isBackup(path.join(folder, one.name)));

/** Sharing a folder doesn't grant permission to set instructions for the next coding session. */
function refuseInstructionName(name) {
  // Case-insensitive disks, invisible marks, compatibility forms and Windows suffixes or streams.
  const plain = name.normalize("NFKC").replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "").split(":")[0].replace(/[. ]+$/, "");
  if (/^(?:AGENTS(?:\.override)?|CLAUDE(?:\.local)?)\.md$/iu.test(plain)) {
    fail("Coding instruction files such as AGENTS.md and CLAUDE.md are read-only. The owner can edit them directly.");
  }
}

/** A rename or deletion carries every entry along, including hidden folders. Never follow links or skip an unreadable subtree. */
function checkMovingFolder(full) {
  const waiting = [full];
  const until = Date.now() + PATIENCE_MS;
  while (waiting.length) {
    const folder = waiting.pop();
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (Date.now() > until) fail("Checking this folder for instruction files took too long. It was left in place.");
      refuseInstructionName(entry.name);
      if (entry.isDirectory()) waiting.push(path.join(folder, entry.name));
    }
  }
}

function refuseClosed(full) {
  const parts = nameOf(full).split(path.sep);
  if (parts.some(isClosed)) fail(`${nameOf(full)} is hidden (a name that begins with a dot). Programs keep passwords in such places, so it stays closed.`);
  // A Windows disk also opens .env as ENV~1, a name that isn't in any list.
  parts.forEach((part, i) => {
    const folder = path.join(ROOT, ...parts.slice(0, i));
    if (/~\d/.test(part) && lstat(path.join(folder, part)) && !readdirSync(folder).includes(part)) fail(`There is nothing called ${part} in ${nameOf(folder)}.`);
    if (isBackup(path.join(folder, part))) fail(`Switchyard's backups are in ${nameOf(path.join(folder, part))}, with all passwords in them, so it stays closed.`);
  });
}

/** The full path of something, if it really lies in one of the folders and isn't hidden. Neither dots nor links lead there. */
function place(words, change) {
  const full = path.resolve(ROOT, String(words));
  if (!isInside(full)) fail(`${words} is outside of the opened folders.`);
  if (change) nameOf(full).split(/[\\/]/).forEach(refuseInstructionName);
  let there = full;
  while (!lstat(there)) there = path.dirname(there);
  let real = null;
  try { real = realpathSync(there); } catch { /* a link to something that isn't here */ }
  if (real !== ROOT && !(real && isInside(real))) fail(`${words} leads outside of the opened folders.`);
  refuseClosed(full);
  refuseClosed(real);
  if (change) nameOf(real).split(/[\\/]/).forEach(refuseInstructionName);
  if (change === "move" && lstat(full)?.isDirectory()) checkMovingFolder(full);
  return full;
}

function existing(words, change) {
  const full = place(words, change);
  if (!lstat(full)) {
    const [folder, base] = [nameOf(path.dirname(full)), path.basename(full)];
    fail(folder ? `There is nothing called ${base} in ${folder}.` : `There is no folder called ${base}.`);
  }
  return full;
}

const inWords = { EACCES: "Its rights don't allow that. Only the person it belongs to can change them.", EPERM: "Its rights don't allow that.", EROFS: "This folder was only opened for reading.", ENOSPC: "The disk is full.", ENAMETOOLONG: "This name is too long." };

/** Changes when the file does. */
const markOf = (info) => `${info.size}-${Math.round(info.mtimeMs)}-${info.ino}`;

function list({ path: words }) {
  const full = existing(words);
  if (!statSync(full).isDirectory()) fail(`${nameOf(full)} is a file, not a folder.`);
  const inside = readdirSync(full, { withFileTypes: true });
  const closed = inside.filter((one) => staysClosed(full, one));
  const all = inside.filter((one) => !isHidden(one.name) && !closed.includes(one));
  const order = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
  all.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || order.compare(a.name, b.name));
  return {
    total: all.length,
    hidden: closed.length,
    entries: all.slice(0, MOST_ENTRIES).map((one) => {
      const info = lstatSync(path.join(full, one.name));
      return { name: one.name, folder: one.isDirectory(), size: one.isDirectory() ? 0 : info.size, at: Math.round(info.mtimeMs) };
    }),
  };
}

/** "Müller" and "muller" are the same to somebody who searches. */
const plain = (text) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** `passed`: counts the hidden ones, which are never looked into. */
function* filesIn(folders, until, passed = { hidden: 0 }) {
  const waiting = [...folders];
  while (waiting.length) {
    const folder = waiting.pop();
    let entries;
    try { entries = readdirSync(folder, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (Date.now() > until) return;
      const closed = staysClosed(folder, entry);
      if (closed) passed.hidden++;
      if (closed || isHidden(entry.name) || entry.name === "node_modules") continue;
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) waiting.push(full);
      else if (entry.isFile()) yield full;
    }
  }
}

function find({ in: folders, words }) {
  const wanted = plain(words).split(/\s+/).filter(Boolean);
  if (!wanted.length) fail("Say what to look for.");
  const until = Date.now() + PATIENCE_MS;
  const [byName, byText] = [[], []];
  let unread = 0;
  for (const full of filesIn(folders.map((folder) => existing(folder)), until)) {
    const name = nameOf(full);
    const [whole, base] = [plain(name), plain(path.basename(full))];
    const info = lstat(full);
    if (!info) continue;
    const hit = { path: name, size: info.size, at: Math.round(info.mtimeMs) };
    if (wanted.every((word) => whole.includes(word)) && wanted.some((word) => base.includes(word))) { byName.push(hit); continue; }
    if (PAPERS.test(name)) { unread++; continue; }
    if (NEVER_TEXT.test(name) || info.size > MOST_TEXT || info.size === 0) continue;
    let bytes;
    try { bytes = readFileSync(full); } catch { continue; }
    if (bytes.subarray(0, 4096).includes(0)) continue;
    const text = bytes.toString("utf8");
    if (!wanted.every((word) => plain(text).includes(word))) continue;
    const best = text.split("\n").map((line) => ({ line, times: wanted.filter((word) => plain(line).includes(word)).length })).reduce((a, b) => (b.times > a.times ? b : a));
    byText.push({ ...hit, line: best.line.trim().slice(0, 200) });
  }
  const newest = (a, b) => b.at - a.at;
  const hits = [...byName.sort(newest), ...byText.sort(newest)];
  return { hits: hits.slice(0, MOST_HITS), total: hits.length, unread, complete: Date.now() <= until };
}

function read({ path: words, most }) {
  const full = existing(words);
  const info = statSync(full);
  if (info.isDirectory()) fail(`${nameOf(full)} is a folder, not a file.`);
  if (info.size > most) fail(`${nameOf(full)} is too big to read (${Math.ceil(info.size / 1e6)} MB).`);
  return [{ size: info.size, at: Math.round(info.mtimeMs), mark: markOf(info) }, readFileSync(full)];
}

function state({ paths, change }) {
  const until = Date.now() + PATIENCE_MS / 2;
  return {
    states: paths.map((words) => {
      const full = place(words, change);
      const info = lstat(full);
      if (!info) return { path: nameOf(full), kind: null, files: 0, hidden: 0, size: 0, at: 0, mark: "" };
      if (!info.isDirectory()) return { path: nameOf(full), kind: "file", files: 1, hidden: 0, size: info.size, at: Math.round(info.mtimeMs), mark: markOf(info) };
      let [files, size, at] = [0, 0, info.mtimeMs];
      const passed = { hidden: 0 };
      for (const file of filesIn([full], until, passed)) {
        const one = lstat(file);
        if (one) { files++; size += one.size; at = Math.max(at, one.mtimeMs); }
      }
      return { path: nameOf(full), kind: "folder", files, ...passed, size, at: Math.round(at), mark: `${files}-${size}-${Math.round(at)}` };
    }),
  };
}

const folderOf = (full) => path.join(ROOT, nameOf(full).split(path.sep)[0]);
/** "2026-12-26 15.55.10" on the clock of the owner, who may look into the trash. Sweden writes it like that. */
const now = (zone) => new Date().toLocaleString("sv-SE", { timeZone: zone }).replaceAll(":", ".");

/** Moves something into the trash of its folder. Answers with its place in there. */
function throwAway(full, stamp) {
  const trash = path.join(folderOf(full), TRASH);
  for (const old of existsSync(trash) ? readdirSync(trash) : []) {
    const at = Date.parse(old.replace(" ", "T").replaceAll(".", ":") + "Z");
    if (at && Date.now() - at > KEEP_MS) rmSync(path.join(trash, old), { recursive: true, force: true });
  }
  const target = path.join(trash, stamp, path.relative(folderOf(full), full));
  mkdirSync(path.dirname(target), { recursive: true });
  renameSync(full, target);
  return target;
}

/** New folders get the same rights for the group as the one they are in. */
function makeFolder(folder) {
  let there = folder;
  while (!lstat(there)) there = path.dirname(there);
  process.umask(statSync(there).mode & 0o020 ? 0o002 : 0o022);
  mkdirSync(folder, { recursive: true });
}

function write({ path: words, replaces, zone }, content) {
  const full = place(words, "write");
  if (!path.relative(folderOf(full), full)) fail(`${nameOf(full)} is a whole folder.`);
  const old = lstat(full);
  if (old?.isDirectory()) fail(`${nameOf(full)} is a folder.`);
  if (old && replaces === undefined) fail(`There is already a file ${nameOf(full)}.`);
  if (replaces !== undefined && (!old || markOf(old) !== replaces)) fail(`${nameOf(full)} was changed in the meantime, so it was left as it is.`);
  makeFolder(path.dirname(full));
  // A pre-existing temporary name could be a link to an instruction file.
  const fresh = path.join(path.dirname(full), `.switchyard-${randomUUID()}.new`);
  try {
    writeFileSync(fresh, content, { flush: true, flag: "wx" });
    if (old) chmodSync(fresh, old.mode & 0o777);
    const kept = old ? throwAway(full, now(zone)) : null;
    try { renameSync(fresh, full); } catch (error) { if (kept) renameSync(kept, full); throw error; }
    return { size: content.length, old: kept && nameOf(kept) };
  } finally {
    rmSync(fresh, { force: true });
  }
}

/** Moves things and throws things away: all of it, or nothing. */
function tidy({ move, trash, zone }) {
  const steps = [
    ...Object.entries(move).map(([from, to]) => ({ from: existing(from, "move"), to: place(to, "write") })),
    ...trash.map((from) => ({ from: existing(from, "move"), to: null })),
  ];
  const targets = new Set();
  for (const { from, to } of steps) {
    if (from === folderOf(from) || to === folderOf(to ?? from)) fail(`${nameOf(from)} is a whole folder. Only what is in it can be moved or thrown away.`);
    if (steps.some((other) => other.from !== from && from.startsWith(`${other.from}${path.sep}`)) || steps.filter((other) => other.from === from).length > 1) fail(`${nameOf(from)} is in the list twice.`);
    if (!to) continue;
    if (to.startsWith(`${from}${path.sep}`)) fail(`${nameOf(from)} can't be moved into itself.`);
    const there = lstat(to);
    // Only other capital letters in the name, on a disk that doesn't tell them apart.
    if (there && there.ino !== lstat(from).ino) fail(`There is already something called ${nameOf(to)}.`);
    if (targets.has(to)) fail(`Two things would be called ${nameOf(to)}.`);
    targets.add(to);
  }
  const stamp = now(zone);
  const undo = [];
  const used = new Set();
  const discard = (full) => {
    const kept = throwAway(full, stamp);
    undo.push(() => renameSync(kept, full));
    used.add(nameOf(path.join(folderOf(full), TRASH, stamp)));
  };
  try {
    for (const { from, to } of steps) {
      if (!to) { discard(from); continue; }
      makeFolder(path.dirname(to));
      try {
        renameSync(from, to);
        undo.push(() => renameSync(to, from));
      } catch (error) {
        if (error.code !== "EXDEV") throw error;
        // Into another opened folder: copy it, and keep the original in the trash.
        undo.push(() => rmSync(to, { recursive: true, force: true }));
        cpSync(from, to, { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false, verbatimSymlinks: true });
        discard(from);
      }
    }
  } catch (error) {
    for (const back of undo.reverse()) back();
    throw error;
  }
  return { moved: Object.keys(move).length, trashed: trash.length, trash: [...used] };
}

/** However deep they are. */
function backupsIn(folder) {
  let inside;
  try { inside = readdirSync(folder, { withFileTypes: true }); } catch { return []; }
  return inside.filter((one) => one.isDirectory() && !isHidden(one.name)).map(({ name }) => path.join(folder, name)).flatMap((one) => (isBackup(one) ? [one] : backupsIn(one)));
}

/** A file or folder with everything in it that isn't hidden, as an archive. */
function pack({ path: words }) {
  const full = existing(words);
  const without = backupsIn(full).flatMap((one) => ["--exclude", path.relative(path.dirname(full), one).replace(/[\\*?[\]]/g, "\\$&")]);
  const archive = () => new Promise((resolve) => {
    spawn("tar", ["-c", "-C", path.dirname(full), "--exclude", ".*", ...without, "--", path.basename(full)], { stdio: ["ignore", "inherit", "inherit"] }).on("close", resolve).on("error", resolve);
  });
  return [{ name: path.basename(full) }, archive];
}

const about = ({ path: words }) => {
  const info = statSync(existing(words));
  return { folder: info.isDirectory(), uid: info.uid, gid: info.gid };
};

/** Folders that people have, when this sees the whole disk: for the owner to choose from, never for the assistant. */
function suggest() {
  const foldersIn = (at) => {
    try {
      return readdirSync(path.join(ROOT, at), { withFileTypes: true }).filter((one) => one.isDirectory() && !isHidden(one.name)).map(({ name }) => `${at}/${name}`);
    } catch { return []; }
  };
  const people = ["home", "Users", "host_mnt/Users", "run/desktop/mnt/host/c/Users", "media", "run/media"].flatMap(foldersIn).flatMap(foldersIn);
  return { folders: [...people, ...["root", "mnt", "mnt/user", "srv", "volume1", "Volumes"].flatMap(foldersIn)].filter((at) => !isBackup(path.join(ROOT, at))).slice(0, 1000) };
}

const DO = { about, list, find, read, state, write, tidy, pack, suggest };

const parts = [];
for await (const part of process.stdin) parts.push(part);
const input = Buffer.concat(parts);
const end = input.indexOf(10);
const { do: what, ...question } = JSON.parse(input.subarray(0, end).toString());
const out = (data) => new Promise((resolve) => { process.stdout.write(data, resolve); });
const say = (answer) => out(`${JSON.stringify(answer)}\n`);
try {
  const answer = DO[what](question, input.subarray(end + 1));
  const [first, content] = Array.isArray(answer) ? answer : [answer, null];
  await say(first);
  if (Buffer.isBuffer(content)) await out(content);
  else await content?.();
} catch (error) {
  await say({ problem: error instanceof Problem ? error.message : inWords[error.code] ?? `It didn't work (${error.code ?? error.message}).` });
}
