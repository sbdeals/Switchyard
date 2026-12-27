import { randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { UserError } from "./errors.js";
import { sleep } from "./util.js";

export interface DokploySession {
  schemaVersion: 1;
  base: string;
  email: string;
  cookie: string;
  expiresAt: number;
}

/** Separate caches for each config, always beside that config (never copied between users). */
export function sessionPath(configFilePath: string): string {
  return join(dirname(configFilePath), `${basename(configFilePath)}.session.json`);
}

function cacheError(path: string, error: unknown): UserError {
  const code = (error as NodeJS.ErrnoException).code ?? "error";
  return new UserError(
    `Cannot access the Dokploy session file ${path} (${code}). ` +
    (path.startsWith("/etc/switchyard/")
      ? "Run with sudo: needs to write /etc/switchyard. To use client commands without sudo, configure your own credentials in your user config."
      : "Check the directory permissions, or set SWITCHYARD_CONFIG to a config you own."),
  );
}

export function readSession(configFilePath: string, base: string, email: string): DokploySession | undefined {
  const path = sessionPath(configFilePath);
  let fd: number | undefined;
  try {
    // Never follow a cache symlink, and never use a shared or foreign-owned token.
    const expected = lstatSync(path);
    if (!expected.isFile()) return undefined;
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.dev !== expected.dev || stat.ino !== expected.ino || stat.size > 65536) return undefined;
    const mode = stat.mode & 0o777;
    if (process.platform !== "win32" && ((mode !== 0o600 && mode !== 0o400) || stat.uid !== process.getuid?.())) return undefined;
    const value: unknown = JSON.parse(readFileSync(fd, "utf8"));
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    const session = value as Partial<DokploySession>;
    if (
      session.schemaVersion !== 1 || session.base !== base || session.email !== email ||
      typeof session.cookie !== "string" || !session.cookie || /[^\x20-\x7e]/.test(session.cookie) ||
      typeof session.expiresAt !== "number" || !Number.isFinite(session.expiresAt) || session.expiresAt <= Date.now()
    ) return undefined;
    return session as DokploySession;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP" || isRefusal(error) || error instanceof SyntaxError) return undefined;
    throw cacheError(path, error);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function writeSession(configFilePath: string, session: DokploySession): void {
  const path = sessionPath(configFilePath);
  const dir = dirname(path);
  const temporary = join(dir, `.${basename(path)}.${randomUUID()}.tmp`);
  let created = false;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fd = openSync(temporary, "wx", 0o600);
    created = true;
    try {
      try {
        fchmodSync(fd, 0o600);
      } catch (error) {
        if (process.platform !== "win32") throw error;
      }
      writeFileSync(fd, JSON.stringify(session) + "\n", "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } catch (error) {
    throw cacheError(path, error);
  } finally {
    if (created) rmSync(temporary, { force: true });
  }
}

export function clearSession(configFilePath: string): void {
  const path = sessionPath(configFilePath);
  try {
    rmSync(path, { force: true });
  } catch (error) {
    throw cacheError(path, error);
  }
}

function removeLock(directory: string, owner?: string): void {
  // A successor owns a different marker. rmdir also refuses nonempty directories.
  for (const folder of owner ? [join(directory, owner), directory] : [directory]) {
    try {
      rmdirSync(folder);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
    }
  }
}

/** Remove a lock whose owner is gone. Returns false if there's no lock at all. */
function recoverAbandonedLock(lock: string): boolean {
  try {
    if (!lstatSync(lock).isDirectory()) throw new UserError(`Invalid Dokploy session lock: ${lock}`);
    const [owner] = readdirSync(lock);
    if (!owner) {
      // An owner can exit between removing its marker and the empty directory.
      removeLock(lock);
      return true;
    }
    const match = /^(\d+)-[\da-f-]{36}$/.exec(owner);
    if (!match) return true;
    try {
      process.kill(Number(match[1]), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") removeLock(lock, owner);
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return false;
  }
}

/** Windows says EBUSY when another program, such as a virus scanner, has it open. */
const isRefusal = (error: unknown): boolean => ["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "");

/** Serialize cache misses and 401 refreshes across CLI processes. On read-only
 * mounts the command can still authenticate and use its session in memory. */
export async function withSessionLock<T>(
  configFilePath: string,
  operation: (writable: boolean) => Promise<T>,
): Promise<T> {
  const path = sessionPath(configFilePath);
  const owner = `${process.pid}-${randomUUID()}`;
  const candidate = join(dirname(path), `.${basename(path)}.${owner}.tmp`);
  const lock = join(dirname(path), `.${basename(path)}.lock`);
  let holding: string | undefined;
  let markerCreated = false;
  let writable = false;
  try {
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      mkdirSync(candidate, { mode: 0o700 });
      holding = candidate;
      mkdirSync(join(candidate, owner), { mode: 0o700 });
      markerCreated = true;
      const deadline = performance.now() + 20_000;
      let refusals = 0;
      while (!writable) {
        try {
          // Atomic publication of a NONEMPTY directory; cannot replace a live lock.
          renameSync(candidate, lock);
          holding = lock;
          writable = true;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "EEXIST" && code !== "ENOTEMPTY" && !isRefusal(error)) throw error;
          // On Windows a collision reports EPERM, too, and so does a lock that another
          // command removes at this moment. Only a cache that goes on refusing for a
          // second without a lock is read-only.
          try {
            if (!recoverAbandonedLock(lock) && isRefusal(error)) throw error;
            refusals = 0;
          } catch (refusal) {
            if (!isRefusal(refusal) || ++refusals > 20) throw refusal;
          }
          if (performance.now() >= deadline) throw new UserError(`Timed out waiting for the Dokploy session file ${path}. Retry the command.`);
          await sleep(50);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EROFS" && !isRefusal(error)) throw error;
    }
    return await operation(writable);
  } finally {
    // Windows refuses while another command reads or removes the folder. The next command
    // clears away what stays.
    for (let tries = 0; holding && tries < 20; tries++) {
      try {
        removeLock(holding, markerCreated ? owner : undefined);
        holding = undefined;
      } catch (error) {
        if (!isRefusal(error)) throw error;
        await sleep(50);
      }
    }
  }
}
