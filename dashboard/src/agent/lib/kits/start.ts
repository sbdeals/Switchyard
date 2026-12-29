/** What this part does while nobody is looking. Starts when the assistant first wakes or resumes. */
import "server-only";
import { actAs, SYSTEM } from "../core/actor";
import { subscribe } from "../core/live";
import { withSystemSession } from "../dokploy";
import { redactErrorMessage } from "../error-redaction";
import { clearPreviousBox } from "./boxes";
import { KIT_IDS } from "./catalogue";
import { noticeRemoved } from "./remove";
import { kitState } from "./state";

const LOOK_EVERY_MS = 10 * 60_000;
/** Of the short work that a restart may have cut off. */
const BOXES = ["films", "lights", "papers", "look", "upload"] as const;

const isOurs = (id: string) => KIT_IDS.some((kit) => {
  const { projectId, parts } = kitState(kit);
  return id === projectId || Object.values(parts).some((part) => part.where === "here" && part.composeId === id);
});

export function startKits(): void {
  for (const box of BOXES) clearPreviousBox(`switchyard-kit-${box}`).catch((error) => console.warn(`[kits] ${box}:`, redactErrorMessage(error, "still there")));

  let looking = false;
  let again = false;
  const look = async () => {
    if (looking) { again = true; return; }
    looking = true;
    do {
      again = false;
      await withSystemSession(() => actAs(SYSTEM, noticeRemoved)).catch((error) => console.warn("[kits] looking what is there:", redactErrorMessage(error, "failed")));
    } while (again);
    looking = false;
  };
  // Somebody did something with one of these apps in the yard. Perhaps they removed it.
  subscribe((event) => { if (event.type === "activity" && event.entry.target && isOurs(event.entry.target.id)) void look(); });
  // Or somewhere else, where Switchyard doesn't hear of it.
  setInterval(() => void look(), LOOK_EVERY_MS).unref();
}
