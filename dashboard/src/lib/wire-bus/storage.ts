import "server-only";
import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { WireBusError } from "./validation";

export const storageFailure = () => new WireBusError(503, "WIRE_STORAGE_UNAVAILABLE");

/**
 * If `directory` already exists as a real directory, return its canonical
 * path. macOS tmp and home-cache paths are often reached through `/var` →
 * `/private/var`; directoryStamp compares the lexical path to realpath and
 * would otherwise fail closed on a usable volume. A symlink root is left
 * lexical so prepare() still refuses to mkdir through it.
 */
export function canonicalExistingDir(directory: string): string {
  const resolved = path.resolve(directory);
  const stat = lstatSync(resolved, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return resolved;
  return realpathSync.native(resolved);
}

// Validate ancestors before creating any children. A recursive mkdir would
// silently create the project outside the volume through a symlinked parent.
function prepare(directory: string) {
  let current = path.parse(directory).root;
  for (const part of directory.slice(current.length).split(path.sep)) {
    current = path.join(current, part);
    if (!lstatSync(current, { throwIfNoEntry: false })) {
      try { mkdirSync(current, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    if (!lstatSync(current).isDirectory()) throw storageFailure();
  }
}

export function directoryStamp(directory: string) {
  const stat = lstatSync(directory, { bigint: true });
  if (!stat.isDirectory() || realpathSync.native(directory) !== directory) throw storageFailure();
  return [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join(":");
}

export function readRegular(file: string, limit: number) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw storageFailure();
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

/** The lock covers index refresh, deduplication, compute and publication.
 * Contention is retryable. Never steal a lock based on elapsed time. Publishing
 * a unique revision on unlock invalidates other processes' cached indexes even
 * on volumes where successive renames have indistinguishable timestamps. */
export function withProjectLock<T>(directory: string, run: (previous: string | undefined, revision: string) => T): T {
  const lock = directory + ".lock";
  const marker = directory + ".revision";
  const revision = randomUUID();
  let fd: number;
  try {
    prepare(directory);
    fd = openSync(lock, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new WireBusError(503, "WIRE_STORAGE_BUSY");
    throw storageFailure();
  }
  try {
    writeFileSync(fd, revision);
    const previous = lstatSync(marker, { throwIfNoEntry: false }) ? readRegular(marker, 36) : undefined;
    const result = run(previous, revision);
    // The rename is the point of publication. Flush the directory before
    // acknowledging it, after charging the live reservation. An fsync error
    // here leaves a visible receipt, so a retry must neither charge again
    // nor replace it with a dead letter.
    if (process.platform === "linux") {
      const parent = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { fsyncSync(parent); } finally { closeSync(parent); }
    }
    return result;
  } catch (error) {
    if (error instanceof WireBusError) throw error;
    throw storageFailure();
  } finally {
    try {
      closeSync(fd);
      if (realpathSync.native(lock) !== lock) throw storageFailure();
      renameSync(lock, marker);
    } catch { throw storageFailure(); }
  }
}

/** Publish only flushed, complete files. A crash before rename leaves an
 * ignored temporary file and the previous signed receipt intact. */
export function publish(directory: string, stamp: string, file: string, bytes: string) {
  const temp = file + "." + randomUUID() + ".tmp";
  let created = false;
  try {
    if (stamp !== directoryStamp(directory)) throw storageFailure();
    const fd = openSync(temp, "wx", 0o600);
    created = true;
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temp, file);
    created = false;
    return directoryStamp(directory);
  } catch {
    if (created) {
      try { unlinkSync(temp); } catch { /* An unpublished temp is ignored on restart. */ }
    }
    throw storageFailure();
  }
}
