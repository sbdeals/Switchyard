/** Shared by the owner CLI and gateway. Never interpret absence or bad data as full access. */
import { createHash, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { isUtf8 } from "node:buffer";

export interface Grant {
  id: string;
  name: string;
  projectId: string;
  environmentId?: string;
  role: "viewer" | "operator";
  /** Absent on 1.2.0 grants. Never upgrade a bearer token in place. */
  runtime?: true;
  expiresAt: number;
  audience: string;
  tokenHash: string;
}

export const MAX_GRANTS = 500;
export const TOKEN_PATTERN = /^sy_mcp_[A-Za-z0-9_-]{43}$/;
const hash = /^[a-f0-9]{64}$/;
const resource = /^[\w-]{1,128}$/;
const fields = new Set(["id", "name", "projectId", "environmentId", "role", "runtime", "expiresAt", "audience", "tokenHash"]);

export function grantAudience(url: string, email: string): string {
  return createHash("sha256").update(JSON.stringify([url, email])).digest("hex");
}

function invalid(): never {
  throw new Error("Invalid Switchyard MCP grant store.");
}

function matches(value: unknown, pattern: RegExp): boolean {
  return typeof value === "string" && pattern.test(value);
}

export function parseGrants(text: string): { version: 1; grants: Grant[] } {
  let data;
  try { data = JSON.parse(text); } catch { invalid(); }
  if (data?.version !== 1 || Object.keys(data).length !== 2 ||
      !Array.isArray(data.grants) || data.grants.length > MAX_GRANTS) invalid();
  const ids = new Set<string>();
  const hashes = new Set<string>();
  for (const g of data.grants) {
    if (!g || Object.keys(g).some((key) => !fields.has(key)) ||
        !matches(g.id, /^[a-f0-9]{32}$/) || ids.has(g.id) ||
        !matches(g.tokenHash, hash) || hashes.has(g.tokenHash) || !matches(g.audience, hash) ||
        typeof g.name !== "string" || !g.name || g.name !== g.name.trim() ||
        g.name.length > 80 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(g.name) ||
        !matches(g.projectId, resource) ||
        (g.runtime !== undefined && g.runtime !== true) ||
        (g.environmentId !== undefined && !matches(g.environmentId, resource)) ||
        !Number.isSafeInteger(g.expiresAt) || g.expiresAt <= 0 || g.expiresAt > 8.64e15 ||
        (g.role !== "viewer" && g.role !== "operator")) invalid();
    ids.add(g.id);
    hashes.add(g.tokenHash);
  }
  return data;
}

export function readGrants(path: string) {
  const before = lstatSync(path);
  if (!before.isFile()) invalid();
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size > 1024 * 1024 ||
        (process.platform !== "win32" && ((stat.mode & 0o077) || stat.uid !== process.getuid?.()))) invalid();
    const bytes = readFileSync(fd);
    if (!isUtf8(bytes)) invalid();
    return parseGrants(bytes.toString("utf8"));
  } finally {
    closeSync(fd);
  }
}

/** Reload for every request, including tool discovery and calls on an open connection. */
export function authenticate(path: string, audience: string, token: string): Grant | undefined {
  if (!TOKEN_PATTERN.test(token)) return;
  const digest = createHash("sha256").update(token).digest();
  try {
    const grant = readGrants(path).grants.find((g) => timingSafeEqual(digest, Buffer.from(g.tokenHash, "hex")));
    if (grant && grant.audience === audience && grant.expiresAt > Date.now()) return grant;
  } catch {
    // A missing, unreadable or partially replaced store invalidates all access.
  }
}
