import "server-only";
import { createHash, randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { opendir, rename } from "node:fs/promises";
import { join, posix } from "node:path";
import type { ToolContext, ToolInput } from "./contract";
import {
  entryInfo, ownerBackup, ownerEntryAllowed, OwnerFileError, ownerFolderStamp, pathsOverlap,
  readOwnerBytes, resolveOwnerPath, saveOwnerBytes,
} from "./owner-paths";

const MAX_ENTRIES = 2_000;
const MAX_BYTES = 50 * 1024 * 1024;
const stale = () => new OwnerFileError("The reviewed files or folder grants changed. Review the operation again.");
const limit = () => new OwnerFileError("Choose fewer files. Each operation allows 2,000 entries and copies allow 50 MiB.");
const mark = (s?: Stats) => s && [s.ino, s.dev, s.mode, s.ctimeMs, s.mtimeMs, s.size];
const digest = (...items: unknown[]) => createHash("sha256").update(JSON.stringify(items)).digest("hex");
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

interface Entry { ref: string; info: Stats }

/** No recursive glob or stat follows links. Renaming a folder containing a
 * protected entry would rename that entry too, so reject the entire move. */
export async function* children(ctx: ToolContext, folders: string[], budget: { left: number },
  recursive: boolean, moving = false): AsyncGenerator<Entry> {
  const pending = [...folders];
  while (pending.length) {
    const ref = pending.pop()!;
    const dir = await opendir(await resolveOwnerPath(ctx, ref, "directory"));
    for await (const entry of dir) {
      ctx.signal.throwIfAborted();
      if (--budget.left < 0) return;
      const child = ref + "/" + entry.name;
      const info = ownerEntryAllowed(entry.name, moving) && (entry.isDirectory() || entry.isFile())
        ? await entryInfo(join(dir.path, entry.name)) : undefined;
      if (!info || (!info.isDirectory() && !(info.isFile() && info.nlink === 1)) || child.length > 1_000) {
        if (moving) throw new OwnerFileError("That folder contains a protected entry. Move individual files instead.");
        continue;
      }
      if (recursive && info.isDirectory()) pending.push(child);
      yield { ref: child, info };
    }
  }
}

// Short-lived, bounded workspace copies. No global readable copy names,
// raw host paths or cleartext copies on disk. Recheck the grant on reuse.
interface Copy {
  scope: string; expires: number; grant: string; alias: string;
  files: Map<string, Buffer>; size: number;
}
const copies = (globalThis as typeof globalThis & { switchyardOwnerCopies?: Map<string, Copy> })
  .switchyardOwnerCopies ??= new Map();
const scope = (ctx: ToolContext) => digest(ctx.actorId, ctx.sessionId, ctx.projectId, ctx.organizationId, ctx.environmentId);

export async function workspaceBytes(ctx: ToolContext, ref: string): Promise<Buffer> {
  const [id] = ref.split("/");
  const copy = copies.get(id);
  const bytes = copy?.files.get(ref.slice(id.length + 1));
  if (!copy || !bytes || copy.expires <= Date.now() || copy.scope !== scope(ctx) ||
      copy.grant !== await ownerFolderStamp(ctx, copy.alias, false)) {
    throw new OwnerFileError("Choose a current workspace copy from this chat. It may have expired.");
  }
  return bytes;
}

async function prepareCopy(ctx: ToolContext, file: string) {
  const path = await resolveOwnerPath(ctx, file, "entry");
  const alias = file.split("/")[0], grant = await ownerFolderStamp(ctx, alias, false);
  const info = await entryInfo(path);
  if (!info) throw stale();
  const files = new Map<string, Buffer>(), budget = { left: MAX_ENTRIES };
  const name = posix.basename(file);
  let size = 0;
  const add = async (ref: string) => {
    const data = await readOwnerBytes(ctx, ref, MAX_BYTES - size);
    files.set(name + ref.slice(file.length), data);
    size += data.length;
  };
  if (info.isDirectory()) {
    for await (const entry of children(ctx, [file], budget, true)) {
      if (entry.info.isFile()) await add(entry.ref);
    }
    if (budget.left < 0) throw limit();
    if (!files.size) throw new OwnerFileError("That folder has no visible files to copy.");
  } else await add(file);
  const stamp = digest(grant, file, mark(info), Array.from(files, ([key, bytes]) => [key, hash(bytes)]).sort());
  return { stamp, run: async () => {
    let used = 0;
    for (const [id, item] of copies) {
      if (item.expires <= Date.now()) copies.delete(id);
      else used += item.size;
    }
    if (copies.size >= 64 || used + size > 2 * MAX_BYTES) {
      throw new OwnerFileError("The temporary workspace is full. Copies expire after 15 minutes.");
    }
    const id = "copy:" + randomUUID();
    const ttl = 15 * 60 * 1_000;
    copies.set(id, { expires: Date.now() + ttl, scope: scope(ctx), alias, grant, files, size });
    setTimeout(() => copies.delete(id), ttl).unref();
    return "Copied " + files.size + " file(s) into this chat for up to 15 minutes. " +
      "Use read_owner_file or save_owner_file with copy_of and this workspace path" +
      (info.isDirectory() ? " plus the relative filename" : "") + ".\n" + id + "/" + name;
  } };
}

async function prepareSave(ctx: ToolContext, { file, text, copy_of: copy }: ToolInput) {
  if (typeof file !== "string" || (text === undefined) === (copy === undefined) ||
      (text !== undefined && (typeof text !== "string" || text.length > 400_000)) ||
      (copy !== undefined && typeof copy !== "string")) throw new OwnerFileError("Provide a file and either text or copy_of.");
  const path = await resolveOwnerPath(ctx, file, "destination");
  const grant = await ownerFolderStamp(ctx, posix.dirname(file));
  const data = typeof copy === "string" ? await workspaceBytes(ctx, copy) : text as string;
  const info = await entryInfo(path);
  const old = info ? await readOwnerBytes(ctx, file) : null;
  const stamp = digest(grant, file, mark(info), old && hash(old), hash(data));
  return { stamp, run: async () => {
    const saved = await saveOwnerBytes(ctx, file, data, old);
    return "Saved " + saved.file + "." + (saved.backup ? " The previous version is in " + saved.backup + "." : "");
  } };
}

type Move = { ref: string; source: string; target?: string; to?: string; version: string; signature: string };

async function prepareTidy(ctx: ToolContext, { move = {}, trash = [] }: ToolInput) {
  if (!move || typeof move !== "object" || Array.isArray(move) || !Array.isArray(trash) ||
      Object.values(move).some(v => typeof v !== "string" || !v) || trash.some(v => typeof v !== "string")) {
    throw new OwnerFileError("Provide source and destination paths for moves and a list of paths for trash.");
  }
  const pairs: [string, string | undefined][] = Object.entries(move);
  for (const ref of trash) pairs.push([ref, undefined]);
  if (!pairs.length || pairs.length > 100) throw new OwnerFileError("Choose between 1 and 100 moves or trash operations.");
  const budget = { left: MAX_ENTRIES }, steps: Move[] = [], occupied: string[] = [];
  for (const [ref, destination] of pairs) {
    const source = await resolveOwnerPath(ctx, ref, "change");
    const info = await entryInfo(source);
    if (!info) throw stale();
    const subtree: [string, ReturnType<typeof mark>][] = [];
    if (info.isDirectory()) {
      for await (const child of children(ctx, [ref], budget, true, true)) {
        subtree.push([child.ref, mark(child.info)]);
      }
      if (budget.left < 0) throw limit();
    }
    const signature = digest(mark(info), subtree.sort(), await ownerFolderStamp(ctx, posix.dirname(ref)));
    let to = destination, target: string | undefined;
    if (to) {
      if (!to.includes("/") || to.endsWith("/") || (await entryInfo(await resolveOwnerPath(ctx, to, "destination")))?.isDirectory()) {
        to = to.replace(/\/$/, "") + "/" + posix.basename(ref);
      }
      target = await resolveOwnerPath(ctx, to, "destination");
      if (await entryInfo(target)) throw new OwnerFileError("Choose a destination that does not already exist.");
    }
    for (const path of target ? [source, target] : [source]) {
      if (occupied.some(other => pathsOverlap(path, other))) throw new OwnerFileError("Choose distinct, non-overlapping paths.");
      occupied.push(path);
    }
    const parent = to && await ownerFolderStamp(ctx, posix.dirname(to));
    steps.push({ ref, source, to, target, version: digest(mark(info)), signature: digest(signature, parent) });
  }
  return { stamp: digest(steps), run: () => commitMoves(ctx, steps) };
}

async function commitMoves(ctx: ToolContext, steps: Move[]) {
  const undo: { from: string; to: string }[] = [], results: string[] = [];
  try {
    for (const { source, ref, to, target, version } of steps) {
      const backup = to ? undefined : await ownerBackup(ctx, ref);
      if (to) await resolveOwnerPath(ctx, posix.dirname(to), "write-directory");
      const dest = to ? await resolveOwnerPath(ctx, to, "destination") : backup!.path;
      if ((to && target !== dest) || await resolveOwnerPath(ctx, ref, "change") !== source ||
          digest(mark(await entryInfo(source))) !== version || await entryInfo(dest)) throw stale();
      ctx.signal.throwIfAborted();
      await rename(source, dest);
      undo.push({ from: dest, to: source });
      results.push(ref + " → " + (to || backup!.display));
    }
    return "Moved " + steps.length + " item(s).\n" + results.join("\n");
  } catch (error) {
    let partial = false;
    for (const { from, to } of undo.reverse()) {
      try {
        if (await entryInfo(to)) throw stale();
        await rename(from, to);
      } catch { partial = true; }
    }
    if (partial) throw new OwnerFileError("Some moves could not be reversed. Check the shared folders and .switchyard-trash.");
    throw error;
  }
}

async function prepare(name: string, input: ToolInput, ctx: ToolContext) {
  if (name === "save_owner_file") return prepareSave(ctx, input);
  if (name === "tidy_owner_files") return prepareTidy(ctx, input);
  if (name === "copy_owner_file" && typeof input.file === "string") return prepareCopy(ctx, input.file);
  throw new OwnerFileError("Choose a valid file operation.");
}

export async function ownerFileStamp(name: string, input: ToolInput, ctx: ToolContext) {
  return (await prepare(name, input, ctx)).stamp;
}

export async function changeFiles(name: string, input: ToolInput, ctx: ToolContext) {
  const plan = await prepare(name, input, ctx);
  if (ctx.expectedStamp !== undefined && ctx.expectedStamp !== plan.stamp) throw stale();
  ctx.signal.throwIfAborted();
  return plan.run();
}
