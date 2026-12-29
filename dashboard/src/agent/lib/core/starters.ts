/** What to start with the server. One that fails does not keep the others from starting. */
import "server-only";
import { startActivity } from "../activity/start";
import { startCoders } from "../assistant/coders";
import { startEngine } from "../assistant/engine";
import { startSchedules } from "../assistant/schedules";
import { startBackup } from "../backup/start";
import { startKits } from "../kits/start";
import { startModels } from "../models/start";
import { startVoice } from "../voice/start";
import { startWalls } from "../walls/start";
import { startWatch } from "../watch/start";

export const STARTERS: Record<string, () => void | Promise<void>> = {
  // First: it ends the lines that the old process left open, and nobody may have begun a new one by then.
  "the activity": startActivity,
  "the walls between projects": startWalls,
  "the brain": startModels,
  "the assistant": startEngine,
  "its tasks": startSchedules,
  "its helpers": startCoders,
  "the voice": startVoice,
  "the watch": startWatch,
  "the backups": startBackup,
  "the kits": startKits,
};
