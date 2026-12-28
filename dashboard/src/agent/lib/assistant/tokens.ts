/**
 * The keys between Switchyard, the door and the assistant's computer. Made
 * once, kept in the vault. None of them opens anything of the owner's.
 */
import "server-only";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { putSecret, takeSecret } from "../core/vault";

/**
 * door: what the assistant shows at the door, for its tools and its brain.
 * helper: what Claude Code or Codex shows there while it borrows the brain. It opens nothing else.
 * control: with this the dashboard opens and closes the door.
 * session, api: with these the dashboard talks to the assistant's engine.
 */
export type TokenName = "door" | "helper" | "control" | "session" | "api";

export function tokenFor(name: TokenName): string {
  const known = takeSecret(`assistant.${name}`);
  if (known) return known;
  const made = randomBytes(32).toString("base64url");
  putSecret(`assistant.${name}`, made);
  return made;
}

const hash = (text: string) => createHash("sha256").update(text).digest();

const isToken = (name: TokenName, token: string | null): boolean => token !== null && timingSafeEqual(hash(token), hash(tokenFor(name)));
/** For Switchyard's tools: only the assistant itself. */
export const isDoorToken = (token: string | null): boolean => isToken("door", token);
/** For the brain: one of its helpers as well. */
export const isBrainToken = (token: string | null): boolean => isDoorToken(token) || isToken("helper", token);
