import "server-only";
import { existsSync } from "node:fs";
import { dbFile, notesTrouble } from "@/agent/lib/core/db";
import { dropSecret, putSecret, takeSecret } from "@/agent/lib/core/vault";

export const NEEDS_OWNER = "Two-step sign-in is on. Sign in to Switchyard as the owner to restore background access.";
const SYSTEM_KEY = "dokploy.system";

/** One server-only key store across the dashboard, Agent and Next route bundles.
 * The installer can still run on its existing password before the store opens.
 * Browser credentials and request headers never populate this store. */
export interface SystemKeyStore { read(): string | null; write(key: string): void; clear(): void }
export const systemKeys = globalThis as unknown as { __switchyardSystemKey?: SystemKeyStore };

export function setSystemKeyStore(store: SystemKeyStore | undefined): void {
  systemKeys.__switchyardSystemKey = store;
}

/** Ordinary dashboard visits must not create Agent data on a fresh install. */
export function hasAuthStore(): boolean {
  const file = dbFile();
  return file === ":memory:" || existsSync(file);
}

/** The owner can enable two-step sign-in before starting the assistant.
 * Stored keys also work after a restart while the assistant is asleep. */
export function openSystemKeyStore(): void {
  if (systemKeys.__switchyardSystemKey || notesTrouble()) return;
  let key: string | null | undefined;
  setSystemKeyStore({
    read: () => (key === undefined ? (key = takeSecret(SYSTEM_KEY)) : key),
    write: (value) => { putSecret(SYSTEM_KEY, value); key = value; },
    clear: () => { dropSecret(SYSTEM_KEY); key = null; },
  });
}

/** A missing or damaged store must not block the public installer's login. */
export function storedSystemKey(): string | null {
  try {
    if (!systemKeys.__switchyardSystemKey && hasAuthStore()) openSystemKeyStore();
    return systemKeys.__switchyardSystemKey?.read() ?? null;
  }
  catch { return null; }
}
