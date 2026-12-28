/**
 * Everything that runs while nobody is looking. Started once, when the server
 * starts (src/instrumentation.ts), not when somebody opens the page.
 */
import "server-only";
import { ensureCollector } from "../collector";
import { ensureSystemKey, hasSystemCredentials, onDokployChange, setSystemKeyStore, withSystemSession } from "../dokploy";
import { forgetWorkspace } from "../gateway/workspace";
import { closeInterruptedApprovals } from "./approvals";
import { notesTrouble } from "./db";
import { writeDownChange } from "./dokploy-log";
import { STARTERS } from "./starters";
import { openSystemKeyStore } from "@/lib/dokploy-system-key";

const g = globalThis as unknown as { __switchyardBooted?: boolean };

function log(what: string, error: unknown): void {
  console.warn(`[start] ${what}:`, error instanceof Error ? error.message : error);
}

/** Dokploy may start later than Switchyard, so keep trying. */
async function makeSystemKey(): Promise<void> {
  if (!hasSystemCredentials()) return;
  for (let wait = 2_000; ; wait = Math.min(wait * 2, 5 * 60_000)) {
    try {
      return await withSystemSession(ensureSystemKey);
    } catch (error) {
      log("no key of our own for Dokploy yet", error);
      await new Promise((resolve) => setTimeout(resolve, wait).unref());
    }
  }
}

export function boot(): void {
  if (g.__switchyardBooted) return;
  // All of this needs its own notes. Until they can be used, every page says why not.
  if (notesTrouble()) {
    setTimeout(boot, 30_000).unref();
    return;
  }
  g.__switchyardBooted = true;
  openSystemKeyStore();
  onDokployChange((change) => {
    // What the assistant knows, and the passwords that are hidden from it, would be the ones from before.
    forgetWorkspace();
    writeDownChange(change);
  });
  try {
    closeInterruptedApprovals();
  } catch (error) {
    // Without its notebook Switchyard still shows and manages apps.
    log("could not open Switchyard's own data", error);
    setSystemKeyStore(undefined);
  }
  ensureCollector();
  void makeSystemKey();
  for (const [name, start] of Object.entries(STARTERS)) {
    void Promise.resolve().then(start).catch((error) => log(`could not start ${name}`, error));
  }
}
