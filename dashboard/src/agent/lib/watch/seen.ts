/**
 * What once worked. Something that never did isn't broken but unfinished, and
 * after a restart Switchyard must still know the difference.
 */
import "server-only";
import { one, run } from "../core/db";

export interface Seen {
  /** It ran. */
  ran?: boolean;
  /** Its page at this address answered. `opened`: when it first showed a page after its last update, or 0. */
  page?: { url: string; opened: number };
  /** When somebody stopped it past Dokploy, which still believes that it should run. */
  off?: number;
}

/** A row beside the settings: small, and written rarely. */
const KEY = "watch.seen";
const g = globalThis as unknown as { __switchyardSeen?: Record<string, Seen> };

function everything(): Record<string, Seen> {
  if (!g.__switchyardSeen) {
    const row = one<{ value: string }>("SELECT value FROM settings WHERE key = ?", KEY);
    g.__switchyardSeen = row ? JSON.parse(row.value) as Record<string, Seen> : {};
  }
  return g.__switchyardSeen;
}

function write(): void {
  run(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    KEY, JSON.stringify(everything()), Date.now(),
  );
}

export const seen = (id: string): Seen => everything()[id] ?? {};

export function see(id: string, news: Seen): void {
  const before = seen(id);
  const next = { ...before, ...news };
  if (JSON.stringify(next) === JSON.stringify(before)) return;
  everything()[id] = next;
  write();
}

export function forget(stays: (id: string) => boolean): void {
  const gone = Object.keys(everything()).filter((id) => !stays(id));
  if (!gone.length) return;
  for (const id of gone) delete everything()[id];
  write();
}
