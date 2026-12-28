/**
 * Removes the assistant for good: its computer with everything in it, what it
 * remembers and what was said. Whoever switches it on after that begins anew.
 * Only the owner's pages can do this, so there is no tool for it.
 */
import "server-only";
import { listCopies, ownersOf } from "../backup/copies";
import { isBusy } from "../backup/work";
import { boxState } from "../containers";
import { currentActor, SYSTEM } from "../core/actor";
import { leaveNoGaps, run, transaction } from "../core/db";
import { asOneAction } from "../core/grouping";
import { startJob } from "../core/jobs";
import { publish } from "../core/live";
import { Refusal } from "../core/route";
import { changeSettings, DEFAULT_SETTINGS, getSettings } from "../core/settings";
import type { Job } from "../core/types";
import { forgetAdded } from "./added";
import { leaveCoders } from "./coders";
import { forgetTalk, stopEverything } from "./engine";
import { closeFolders } from "./folders";
import { ASSISTANT, DOOR } from "./home";
import { setPresence } from "./presence";
import { letGo, throwAway } from "./runtime";
import type { AssistantChoices } from "./types";

/** Its part of the notebook. What was done stays in the list, and so does what the brain has cost. */
const FORGET = [
  "DELETE FROM settings WHERE key = 'memory'",
  "DELETE FROM conversations", "DELETE FROM engine_sessions", "DELETE FROM schedules", "DELETE FROM coder_jobs", "DELETE FROM web_visits",
  "DELETE FROM approvals WHERE actor_kind = 'assistant'", "DELETE FROM secrets WHERE name LIKE 'assistant.%'",
  // The trouble is still there, but nobody looks for its cause any more.
  "UPDATE incidents SET state = 'open', conversation_id = NULL WHERE state = 'looking'",
];

/** What the owner has to know before they decide. */
export async function whatIsThere(): Promise<Pick<AssistantChoices, "there" | "copies">> {
  const { on, greeted } = getSettings("assistant");
  const { keep, on: nightly } = getSettings("backup");
  const copied = listCopies().filter(({ parts }) => parts.some(({ owner }) => ownersOf(owner).includes(ASSISTANT)));
  return {
    there: on || greeted || (await boxState(DOOR).catch(() => null)) !== null,
    copies: copied.length ? { keep, nightly, before: copied.some(({ reason }) => reason === "before") } : null,
  };
}

/** Goes on where it stopped if it is asked for again: the name and the rest of the settings go last. */
export function removeAssistant(): Job {
  const { name } = getSettings("assistant");
  if (isBusy()) throw new Refusal(`Switchyard is working on the copies right now, and ${name} is in them. Try again when that is done.`, 409);
  return startJob({ kind: "assistant", subject: "assistant", title: `Removing ${name}` }, async (job) => {
    const { value: gone } = await asOneAction({
      actor: currentActor() ?? SYSTEM, action: "assistant.remove", title: `Removed ${name}, with its memory, its files and its conversations`, target: { kind: "assistant", id: "assistant", name },
    }, async () => {
      job.progress(null, "Stopping what it is doing");
      changeSettings("assistant", { on: false });
      setPresence("off");
      await stopEverything();
      await letGo();
      await leaveCoders();
      await closeFolders();
      job.progress(null, "Deleting its computer and its programs");
      const programsGone = await throwAway();
      await forgetAdded();
      forgetTalk();
      forget();
      return programsGone;
    });
    return gone ? `${name} is gone` : `${name} is gone. Its programs are still on this computer, because something else uses them`;
  });
}

function forget(): void {
  transaction(() => {
    for (const sql of FORGET) run(sql);
    // The copies are made by its clock, and a folder could have been opened a moment ago.
    const { timezone, folders } = getSettings("assistant");
    changeSettings("assistant", { ...DEFAULT_SETTINGS.assistant, timezone, folders });
  });
  leaveNoGaps();
  for (const area of ["schedules", "memory", "computer"]) publish({ type: "settings", area });
}
