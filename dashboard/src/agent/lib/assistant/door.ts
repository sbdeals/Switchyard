/**
 * The dashboard's side of the door (door/door.mjs): what is open right now, and
 * which sites the assistant's computer asked for.
 */
import "server-only";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { addressOf } from "../containers";
import { all, one, run, transaction } from "../core/db";
import { publish } from "../core/live";
import { getSettings } from "../core/settings";
import { CODERS } from "./coder-list";
import { DOOR } from "./home";
import { tokenFor } from "./tokens";
import type { ComputerInfo } from "./types";

export const DOOR_PROGRAM = "/door.mjs";
const KEEP_VISITS = 5_000;

export const doorProgram = (): Promise<string> => readFile(path.join(/*turbopackIgnore: true*/ process.cwd(), "door", "door.mjs"), "utf8");

interface DoorState { startedAt: number; internet: boolean; hosts?: string[]; visits: { n: number; at: number; host: string; port: number; allowed: boolean; reason: string }[] }

interface Seen { startedAt: number; after: number; /** Addresses that are open for a moment. */ guests: Set<readonly string[]> }
const g = globalThis as unknown as { __switchyardDoor?: Seen };
const seen = (g.__switchyardDoor ??= { startedAt: 0, after: 0, guests: new Set() });

async function askDoor(address: string, body?: object): Promise<DoorState> {
  const response = await fetch(`http://${address}/state?after=${seen.after}`, {
    method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${tokenFor("control")}` }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`The door answered ${response.status}.`);
  return await response.json() as DoorState;
}

/** What can be reached while the internet is closed: the makers of the helpers that are there. In private mode nobody. */
export function openHosts(): string[] {
  const makers = getSettings("brain").private ? [] : getSettings("assistant").coders.flatMap((id) => CODERS[id].hosts);
  return [...new Set([...makers, ...[...seen.guests].flat()])];
}

/** Opens the door to these addresses for as long as the work takes. */
export async function withDoorTo<T>(hosts: readonly string[], work: () => Promise<T>): Promise<T> {
  seen.guests.add(hosts);
  try {
    await syncDoor();
    return await work();
  } finally {
    seen.guests.delete(hosts);
    await syncDoor().catch(() => {}); // The next look does it.
  }
}

/**
 * Makes the door be as the owner wants it, and writes down who asked for what.
 * The door starts closed, so after its restart it has to be told again.
 */
export async function syncDoor(): Promise<boolean> {
  const address = await addressOf(DOOR, 8099);
  if (!address) return false;
  const { internet } = getSettings("assistant");
  let state = await askDoor(address);
  if (state.startedAt !== seen.startedAt) {
    // It counts from 1 again.
    Object.assign(seen, { startedAt: state.startedAt, after: 0 });
    state = await askDoor(address);
  }
  writeDown(state.visits);
  const hosts = openHosts();
  if (state.internet !== internet || hosts.join() !== (state.hosts ?? []).join()) await askDoor(address, { internet, hosts });
  return true;
}

function writeDown(visits: DoorState["visits"]): void {
  if (!visits.length) return;
  transaction(() => {
    for (const { at, host, port, allowed, reason } of visits) {
      run("INSERT OR IGNORE INTO web_visits (at, host, port, allowed, reason) VALUES (?, ?, ?, ?, ?)", at, host, port, allowed ? 1 : 0, reason);
    }
    run("DELETE FROM web_visits WHERE id <= (SELECT MAX(id) FROM web_visits) - ?", KEEP_VISITS);
  });
  seen.after = visits.at(-1)!.n;
  publish({ type: "settings", area: "computer" });
}

/** Newest first. */
export function listVisits(limit = 50): ComputerInfo["visits"] {
  return all<{ at: number; host: string; allowed: number; reason: string }>("SELECT at, host, allowed, reason FROM web_visits ORDER BY id DESC LIMIT ?", limit)
    .map((visit) => ({ ...visit, allowed: visit.allowed === 1 }));
}

export const visitCount = (since: number): number => one<{ n: number }>("SELECT COUNT(*) AS n FROM web_visits WHERE at >= ? AND allowed = 1", since)?.n ?? 0;
