import * as crypto from "node:crypto";
import { UserError } from "./errors.js";

/** Byte-compatible content checksum for Docker labels, never a password verifier. */
export function sha256(input: string): string {
  if (crypto.hash) return crypto.hash("sha256", input, "hex");
  // The CLI also supports Node 20 releases before the one-shot API.
  const checksum = crypto.createHash("sha256");
  checksum.end(input, "utf8");
  return (checksum.read() as Buffer).toString("hex");
}

export const PASSWORD_RULE =
  "at least 8 characters, including a capital letter, a small letter, a number and a special character";

/** Dokploy's rule for the password of a new account, since 0.31.5. */
export function isStrongPassword(password: string): boolean {
  return /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/.test(password);
}

/**
 * URL-safe random password that Dokploy accepts for a new account. "_" is the
 * only special character in it, so a double-click still selects all of it.
 */
export function generatePassword(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789_";
  for (;;) {
    const password = Array.from(crypto.randomBytes(24), (byte) => alphabet[byte % alphabet.length]).join("");
    if (isStrongPassword(password)) return password;
  }
}

/** Random hex string for Swarm secrets (mirrors the GUID the docs pipe in). */
export function randomSecret(): string {
  return crypto.randomBytes(24).toString("hex");
}

/** Dokploy's own rule. It refuses admin@localhost and umlauts, for example. */
export function isValidEmail(s: string): boolean {
  return /^(?:[A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/.test(s);
}

export const EMAIL_HINT = "Dokploy needs an email address like you@example.com";

export function parsePort(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new UserError("Use a port number between 1 and 65535.");
  }
  return n;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
