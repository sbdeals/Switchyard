/**
 * While something is put back from a copy, nobody else touches it. An app that
 * started in the middle of it would write into what is only half there.
 */
import "server-only";
import { Refusal } from "../core/route";

const g = globalThis as unknown as { __switchyardPuttingBack?: readonly string[] };

/** `apps`: as Dokploy calls them. None: everything. There is only one at a time (work.ts). */
export async function holding<T>(apps: readonly string[], work: () => Promise<T>): Promise<T> {
  g.__switchyardPuttingBack = apps;
  try {
    return await work();
  } finally {
    delete g.__switchyardPuttingBack;
  }
}

/** Null: nothing. An empty list: everything. */
export const beingPutBack = (): readonly string[] | null => g.__switchyardPuttingBack ?? null;

/** `apps`: what somebody is about to start, change or delete. */
export function refuseWhilePutBack(...apps: { appName: string; name: string }[]): void {
  const held = beingPutBack();
  if (!held) return;
  if (!held.length) throw new Refusal("Everything is being put back from a copy right now. Try again when that is done.", 409);
  const app = apps.find(({ appName }) => held.includes(appName));
  if (app) throw new Refusal(`“${app.name}” is being put back from a copy right now. Try again when that is done.`, 409);
}
