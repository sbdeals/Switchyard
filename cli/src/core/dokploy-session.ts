import { randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { UserError } from "./errors.js";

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
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 65536) return undefined;
    if (process.platform !== "win32" && ((stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid?.())) return undefined;
    const value: unknown = JSON.parse(readFileSync(fd, "utf8"));
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    const session = value as Partial<DokploySession>;
    if (
      session.schemaVersion !== 1 || session.base !== base || session.email !== email ||
      typeof session.cookie !== "string" || !session.cookie || /[\r\n]/.test(session.cookie) ||
      typeof session.expiresAt !== "number" || !Number.isFinite(session.expiresAt) || session.expiresAt <= Date.now()
    ) return undefined;
    return session as DokploySession;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP" || error instanceof SyntaxError) return undefined;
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
