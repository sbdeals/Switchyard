/**
 * Keys and passwords Switchyard keeps for the owner, encrypted.
 *
 * The encryption key comes from the session secret, which is not on the data
 * volume: a copy of the database alone (a backup, for example) gives nothing
 * away. If that secret is changed, the owner types their keys in again.
 */
import "server-only";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { all, one, run } from "./db";

const IV = 12;
const TAG = 16;

function key(): Buffer {
  const secret = process.env.SWITCHYARD_SESSION_SECRET;
  if (!secret) throw new Error("SWITCHYARD_SESSION_SECRET is not set, so Switchyard cannot keep keys safely.");
  return Buffer.from(hkdfSync("sha256", secret, "", "switchyard-vault-v1", 32));
}

/** Also for a cookie that only this server may read. */
export function seal(name: string, value: string): string {
  const iv = randomBytes(IV);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  // The name is part of the seal: an entry cannot be moved to another name.
  cipher.setAAD(Buffer.from(name));
  const text = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), text]).toString("base64url");
}

export function open(name: string, sealed: string): string | null {
  try {
    const bytes = Buffer.from(sealed, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", key(), bytes.subarray(0, IV));
    decipher.setAAD(Buffer.from(name));
    decipher.setAuthTag(bytes.subarray(IV, IV + TAG));
    return Buffer.concat([decipher.update(bytes.subarray(IV + TAG)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/** Enough to recognise a key by, never enough to use it: "sk-a…9f3Q". */
function hintFor(value: string): string {
  return value.length < 16 ? "••••" : `${value.slice(0, 4)}…${value.slice(-4)}`;
}

export function putSecret(name: string, value: string): void {
  run(
    `INSERT INTO secrets (name, sealed, hint, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (name) DO UPDATE SET sealed = excluded.sealed, hint = excluded.hint, updated_at = excluded.updated_at`,
    name, seal(name, value), hintFor(value), Date.now(),
  );
}

/** null if there is none, or if the session secret was changed since. */
export function takeSecret(name: string): string | null {
  const row = one<{ sealed: string }>("SELECT sealed FROM secrets WHERE name = ?", name);
  return row ? open(name, row.sealed) : null;
}

export function dropSecret(name: string): void {
  run("DELETE FROM secrets WHERE name = ?", name);
}

export interface SecretInfo { name: string; hint: string; updatedAt: number; readable: boolean }

/** What there is, without the values. */
export function secretInfo(prefix = ""): SecretInfo[] {
  return all<{ name: string; hint: string; sealed: string; updated_at: number }>(
    "SELECT name, hint, sealed, updated_at FROM secrets ORDER BY name",
  )
    .filter((row) => row.name.startsWith(prefix))
    .map((row) => ({ name: row.name, hint: row.hint, updatedAt: row.updated_at, readable: open(row.name, row.sealed) !== null }));
}

/** Every value in the vault, for taking them out of texts that leave the server. */
export function secretValues(): string[] {
  return all<{ name: string; sealed: string }>("SELECT name, sealed FROM secrets")
    .map((row) => open(row.name, row.sealed))
    .filter((value): value is string => !!value && value.length >= 6);
}
