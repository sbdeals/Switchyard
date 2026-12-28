import "server-only";
import { existsSync } from "node:fs";
import { dbFile, notesTrouble } from "./db";
import { getSettings } from "./settings";

// An upgrade or a visit to the setup page must not change running apps.
// The owner's first "Wake up" starts the services. The scheduler and backups
// then have their own switches and survive the assistant going to sleep.
export async function resumeAgent() {
  if (process.env.SWITCHYARD_RECOVERY === "1" || !existsSync(dbFile()) || notesTrouble()) return;
  const { on, greeted } = getSettings("assistant");
  if (on || greeted) (await import("./boot")).boot();
}
