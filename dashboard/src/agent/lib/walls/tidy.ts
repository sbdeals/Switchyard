/**
 * Clears away what certainly nobody needs. Dokploy has a clean-up of its own
 * every night, but it also deletes the networks and the files of apps that are
 * only stopped, and those never start again. So that one is off.
 */
import "server-only";
import { statfs } from "node:fs/promises";
import { bytes } from "@/agent/components/shell/words";
import { ownContainer } from "../containers";
import { recordActivity } from "../core/activity";
import { SYSTEM } from "../core/actor";
import { quietly } from "../dokploy";
import { removeUnused } from "./docker";

/** Building goes faster with what is left from the last time, but nobody needs more of it than this. */
const BUILD_CACHE = 5 * 1000 ** 3;
const WORTH_A_LINE = 1000 ** 2;

export async function stopNightlyCleanUp(): Promise<void> {
  const { enableDockerCleanup } = await quietly<{ enableDockerCleanup?: boolean }>("settings.getWebServerSettings");
  if (!enableDockerCleanup) return;
  await quietly("settings.updateDockerCleanup", { method: "POST", body: { enableDockerCleanup: false } });
  recordActivity({
    actor: SYSTEM, action: "walls.cleanup", title: "Switched off Dokploy’s nightly clean-up, which deleted too much", result: "done",
    detail: "It belongs to Dokploy, the program that runs your apps, and also deleted what stopped apps need to start again. Switchyard clears away only what nothing uses.",
  });
}

/** What the disk has gained, not what Docker says: it counts what several things share more than once. */
const freeSpace = async () => { const { bavail, bsize } = await statfs("/"); return bavail * bsize; };

export async function tidy(): Promise<void> {
  // A server that somebody runs to develop Switchyard doesn't look after this computer.
  if (!await ownContainer()) return;
  const before = await freeSpace();
  const removed = await removeUnused(BUILD_CACHE);
  const freed = await freeSpace() - before;
  if (!removed || freed < WORTH_A_LINE) return;
  recordActivity({
    actor: SYSTEM, action: "walls.tidy", title: `Freed ${bytes(freed)} on the disk`, result: "done",
    detail: "Old versions of apps and leftovers from building that nothing uses anymore. Apps, also stopped ones, and saved data weren't touched.",
  });
}
