import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { link, lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { z } from "zod";
import { canAdministerWorkspace } from "../../workspace-access";
import { AgentError } from "../errors";
import type { ToolContext } from "./contract";

const MAX_FILE = 50 * 1024 * 1024;
const grants = z.array(z.strictObject({
  projectId: z.string().min(1), organizationId: z.string().min(1).optional(),
  name: z.string().min(1).max(100), path: z.string().min(1), write: z.boolean().default(false),
})).max(256);

/** Only value-free errors cross the file tool boundary. */
export class OwnerFileError extends AgentError {
  constructor(message: string) { super(400, message); }
}

export function requireFileAccess(ctx: ToolContext) {
  ctx.signal.throwIfAborted();
  if (!canAdministerWorkspace(ctx.role) || !ctx.actorId || !ctx.projectId) {
    throw new OwnerFileError("Only a workspace owner or administrator can access shared folders.");
  }
}

export function ownerEntryAllowed(name: string, writing = false): boolean {
  return name.length > 0 && name.length <= 255 && name === name.trim() && !name.startsWith(".") &&
    !/[\\/:*?"<>|\p{Cc}\p{Cf}]/u.test(name) && !name.endsWith(".") && !/~\d/.test(name) &&
    !/^(?:aux|nul|con|prn|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name) &&
    !/^(?:credentials?|secrets?|id_(?:rsa|ed25519|ecdsa|dsa))(?:\.|$)|\.(?:pem|key|pfx|p12)$/i.test(name) &&
    !(writing && /^(?:agents(?:\.override)?|claude(?:\.local)?|gemini|codex|skill|instructions)\.md$/i.test(name));
}

const normalized = (path: string) => resolve(path).normalize().toLowerCase();
export function pathsOverlap(one: string, two: string) {
  const a = normalized(one), b = normalized(two);
  return a === b || a.startsWith(b + sep) || b.startsWith(a + sep);
}

// Host paths come only from the operator. Never let a write grant double
// as a launcher, session store, server key, backup, or other private state.
function allowedRoot(path: string) {
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path) || path.includes("\0")) return false;
  const root = resolve(path), disk = parse(root).root;
  const parts = root.slice(disk.length).split(sep);
  if (root === disk || normalized(root) === normalized(homedir()) ||
      parts.some(p => p.startsWith(".") || /~\d/.test(p)) ||
      /^(?:dev|proc|sys|etc|bin|sbin|windows|system volume information)$/i.test(parts[0]) ||
      (/^(?:users|home)$/i.test(parts[0]) && parts.length <= 2)) return false;
  const protectedPaths = [
    process.env.SWITCHYARD_AGENT_CLI_DIR, process.env.SWITCHYARD_AGENT_CODER_DIR,
    process.env.SWITCHYARD_AGENT_DOCUMENT_READER, process.env.SWITCHYARD_AGENT_KEY_FILE,
    process.env.SWITCHYARD_AGENT_SESSIONS_DIR, process.env.SWITCHYARD_AI_NODES_DIR,
    process.env.SWITCHYARD_BACKUP_DIR, process.env.SWITCHYARD_BUILDER_STATE_DIR,
    process.env.SWITCHYARD_PENDING_CHANGES_DIR, process.env.SWITCHYARD_WIRE_BUS_DIR,
  ];
  return !protectedPaths.some(p => p && pathsOverlap(root, p));
}

function configured(ctx: ToolContext) {
  requireFileAccess(ctx);
  const invalid = new OwnerFileError("The operator must check the AGENT_OWNER_FOLDERS configuration.");
  let value: unknown;
  try { value = JSON.parse(process.env.AGENT_OWNER_FOLDERS || "[]"); } catch { throw invalid; }
  const result = grants.safeParse(value);
  if (!result.success) throw invalid;
  const folders = result.data.filter(g => g.projectId === ctx.projectId && g.organizationId === ctx.organizationId);
  for (const folder of folders) {
    if (!ownerEntryAllowed(folder.name) || !allowedRoot(folder.path) ||
        folders.some(other => other !== folder && (other.name.toLowerCase() === folder.name.toLowerCase() ||
          pathsOverlap(folder.path, other.path)))) throw invalid;
  }
  return folders;
}

export function ownerFolders(ctx: ToolContext) {
  return configured(ctx).map(({ name, write }) => ({ name, write }));
}

export async function entryInfo(path: string) {
  return lstat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return undefined;
    throw new OwnerFileError("The file or folder is unavailable.");
  });
}

const unsafe = () => new OwnerFileError("Choose an ordinary file or folder inside a shared folder. Hidden paths and links are blocked.");
const changed = () => new OwnerFileError("The file changed. Review its current version before trying again.");

async function checkPath(path: string, info: Stats | undefined) {
  if (!info || !(info.isDirectory() || (info.isFile() && info.nlink === 1)) ||
      await realpath(path) !== path) throw unsafe();
}

async function ensureDirectory(path: string) {
  await mkdir(path, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "EEXIST") throw e;
  });
  const stat = await entryInfo(path);
  if (!stat?.isDirectory()) throw unsafe();
  await checkPath(path, stat);
}

type Usage = "file" | "directory" | "entry" | "write" | "write-directory" | "change" | "destination";

/** Alias-relative only. Check every component, including an existing final
 * target. A destination preview never creates parents or replaces anything. */
export async function resolveOwnerPath(ctx: ToolContext, ref: string, usage: Usage): Promise<string> {
  const folders = configured(ctx);
  if (typeof ref !== "string" || ref.length > 1000) throw unsafe();
  const [alias, ...parts] = ref.split("/");
  const folder = folders.find(f => f.name === alias);
  if (!folder) throw new OwnerFileError("Choose a shared folder by name from list_owner_files.");
  const writing = !["file", "directory", "entry"].includes(usage);
  if (writing && !folder.write) throw new OwnerFileError("This folder is read-only. Request write access from the operator.");
  if (parts.some(part => !ownerEntryAllowed(part, writing)) ||
      (!parts.length && !["directory", "entry", "write-directory"].includes(usage))) throw unsafe();
  let path = resolve(folder.path);
  const root = await entryInfo(path);
  if (!root?.isDirectory()) throw new OwnerFileError("This shared folder is unavailable. Check the operator's mount.");
  await checkPath(path, root);
  for (const [index, part] of parts.entries()) {
    ctx.signal.throwIfAborted();
    path = join(path, part);
    const end = index === parts.length - 1;
    const info = await entryInfo(path);
    if (!info) {
      if (usage === "destination") return join(path, ...parts.slice(index + 1));
      if (usage === "write" && end) return path;
      if (usage !== "write" && usage !== "write-directory") throw new OwnerFileError("No such shared file or folder.");
      await ensureDirectory(path);
      continue;
    }
    await checkPath(path, info);
    if ((!end || usage === "directory" || usage === "write-directory") && !info.isDirectory()) throw unsafe();
    if (end && (usage === "file" || usage === "write") && !info.isFile()) throw unsafe();
  }
  return path;
}

function sameFile(a: Stats | undefined, b: Stats | undefined) {
  return a && b ? a.ino === b.ino && a.dev === b.dev && a.size === b.size && a.ctimeMs === b.ctimeMs &&
    a.mtimeMs === b.mtimeMs && a.nlink === b.nlink : a === b;
}

/** Pin the configured grant and target directory without creating it. */
export async function ownerFolderStamp(ctx: ToolContext, ref: string, writing = true): Promise<string> {
  const name = ref.split("/")[0];
  const root = await resolveOwnerPath(ctx, name, writing ? "write-directory" : "directory");
  const path = ref === name ? root : await resolveOwnerPath(ctx, ref, writing ? "destination" : "directory");
  const info = await entryInfo(path), grant = await entryInfo(root);
  if ((info && !info.isDirectory()) || !grant?.isDirectory()) throw unsafe();
  return createHash("sha256").update(JSON.stringify([
    ctx.organizationId, ctx.projectId, ref, writing, root, grant.dev, grant.ino, path, info?.dev, info?.ino,
  ])).digest("hex");
}

export async function readOwnerBytes(ctx: ToolContext, ref: string, maxBytes = MAX_FILE): Promise<Buffer> {
  return readChecked(ctx, await resolveOwnerPath(ctx, ref, "file"), maxBytes);
}

/** Internal to publishing. Hidden files cannot be selected by an agent. */
export async function readOwnerIgnoreFile(ctx: ToolContext, folder: string,
  name: ".gitignore" | ".dockerignore" | "Dockerfile.dockerignore"): Promise<string> {
  if (![".gitignore", ".dockerignore", "Dockerfile.dockerignore"].includes(name)) throw unsafe();
  const path = join(await resolveOwnerPath(ctx, folder, "directory"), name);
  const info = await entryInfo(path);
  if (!info) return "";
  await checkPath(path, info);
  if (!info.isFile()) throw unsafe();
  return (await readChecked(ctx, path, 1024 * 1024)).toString("utf8");
}

async function readChecked(ctx: ToolContext, path: string, maxBytes: number): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    // The publication tool can explicitly request up to its 100 MiB cap.
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || info.size > Math.min(maxBytes, 100 * 1024 * 1024)) {
      throw new OwnerFileError("This file exceeds the size limit for this operation.");
    }
    if (!info.isFile() || info.nlink !== 1 || !sameFile(info, await entryInfo(path)) ||
        await realpath(path) !== path) throw changed();
    const bytes = Buffer.alloc(info.size);
    for (let used = 0; used < bytes.length;) {
      ctx.signal.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, used, Math.min(1024 * 1024, bytes.length - used));
      if (!bytesRead) throw changed();
      used += bytesRead;
    }
    if (!sameFile(info, await handle.stat()) || !sameFile(info, await entryInfo(path)) ||
        await realpath(path) !== path) throw changed();
    ctx.signal.throwIfAborted();
    return bytes;
  } finally { await handle.close(); }
}

/** Keep trash outside the model-visible namespace. The returned display
 * reference lets the operator recover a version by hand. */
export async function ownerBackup(ctx: ToolContext, ref: string) {
  await resolveOwnerPath(ctx, ref, "change");
  const alias = ref.split("/")[0];
  const root = await resolveOwnerPath(ctx, alias, "write-directory");
  const trash = ".switchyard-trash", id = randomUUID(), name = basename(ref);
  await ensureDirectory(join(root, trash));
  await ensureDirectory(join(root, trash, id));
  return { path: join(root, trash, id, name), display: [alias, trash, id, name].join("/") };
}

/** expected=null means create-only. A buffer binds the edit to the bytes the
 * caller reviewed. Link the finished temporary file without clobbering a
 * concurrently created target. An older version is always recoverable. */
export async function saveOwnerBytes(ctx: ToolContext, file: string, data: string | Buffer, expected?: Buffer | null) {
  if (Buffer.byteLength(data) > MAX_FILE) throw new OwnerFileError("A saved file can be at most 50 MiB.");
  const path = await resolveOwnerPath(ctx, file, "write");
  const old = await entryInfo(path);
  if ((expected === null && old) || (expected && (!old || !(await readOwnerBytes(ctx, file)).equals(expected)))) throw changed();
  const temp = join(dirname(path), "." + randomUUID() + ".tmp");
  const handle = await open(temp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(data, { signal: ctx.signal });
      if (old) await handle.chmod(old.mode & 0o777);
      await handle.sync();
    } finally { await handle.close(); }
    const backup = old ? await ownerBackup(ctx, file) : undefined;
    if (await resolveOwnerPath(ctx, file, "write") !== path || !sameFile(old, await entryInfo(path))) throw changed();
    ctx.signal.throwIfAborted();
    if (backup) await rename(path, backup.path);
    try {
      if (old && backup) {
        const moved = await entryInfo(backup.path);
        if (!moved?.isFile() || moved.ino !== old.ino || moved.dev !== old.dev || moved.nlink !== 1 ||
            moved.mtimeMs !== old.mtimeMs || moved.size !== old.size) throw changed();
      }
      await link(temp, path);
    } catch {
      if (backup) {
        try { await link(backup.path, path); await unlink(backup.path); }
        catch { throw new OwnerFileError("Save failed. The prior version remains in the shared folder's .switchyard-trash."); }
      }
      throw changed();
    }
    return { file, backup: backup?.display };
  } finally { await unlink(temp); }
}
