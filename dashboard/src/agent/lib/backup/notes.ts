/**
 * While Switchyard's own notes are damaged, only they are put back, and no app
 * is touched. Nothing here can ask the notes for anything, so what copies there
 * are comes from their folder. When it has worked, Switchyard starts anew, and
 * then it is written down (work.ts#pickUp).
 */
import "server-only";
import { notesTrouble } from "../core/db";
import { Refusal, wordsFor } from "../core/route";
import { alone, busyWith, isBusy, refuseIfBusy } from "./alone";
import { isGood } from "./copies";
import { helperRuns, runHelper, type Ended } from "./helper";
import type { Copy, NotesAnswer } from "./types";
import { whyNotBack } from "./words";

interface State {
  copies: Copy[] | null;
  /** Copies in which they are damaged as well. */
  bad: string[];
  /** What went wrong last. */
  why: string;
  looking?: Promise<void>;
}
const g = globalThis as unknown as { __switchyardNotes?: State };
const state = (g.__switchyardNotes ??= { copies: null, bad: [], why: "" });

/** The newest one in which they are good, as far as anybody has tried. */
function best(): Copy | undefined {
  const all = (state.copies ?? []).filter(({ id, parts, startedAt }) => startedAt <= Date.now() && !state.bad.includes(id) && parts.some(({ kind }) => kind === "notes"));
  return all.find((copy) => isGood(copy, "switchyard")) ?? all[0];
}

/** What went wrong is said as it is, because there is nowhere to write it down. */
async function trying(busy: string, words: string[], then: (ended: Ended) => void): Promise<void> {
  state.why = "";
  try {
    await alone(busy, async () => then(await runHelper(words)));
  } catch (error) {
    console.error("[notes]", error instanceof Error ? error.message : error);
    state.why = wordsFor(error);
  }
}

const look = () => trying("Switchyard is looking for your copies.", ["list"], (ended) => {
  if (ended.heard.folder) state.copies = ended.heard.copies;
  else state.why = whyNotBack(ended, (name) => name);
});

export async function notesNow(owner: boolean): Promise<NotesAnswer> {
  const trouble = notesTrouble();
  const nothing = { trouble, owner, busy: "", why: "", copy: null };
  if (!owner || trouble !== "damaged") return nothing;
  // Going on after a power cut, for example, which may bring them back as well.
  if (!isBusy() && await helperRuns()) return { ...nothing, busy: "Something is still being copied or put back." };
  if (!state.copies && (state.looking || !isBusy())) await (state.looking ??= look().finally(() => { state.looking = undefined; }));
  const copy = best();
  return { trouble, owner, busy: busyWith(), why: state.why, copy: copy ? { id: copy.id, at: copy.startedAt } : null };
}

/** `id`: the copy the owner was told about. */
export function putNotesBack(id: string): void {
  refuseIfBusy();
  if (notesTrouble() !== "damaged" || best()?.id !== id) throw new Refusal("Something has changed in the meantime. Load this page again.", 409);
  void trying("Switchyard's own notes are being put back.", ["notes", id], (ended) => {
    const { back, failed, problems } = ended.heard;
    if (failed?.what === "broken" || failed?.what === "nocopy") state.bad.push(id);
    if (!back) state.why = whyNotBack(ended, (name) => name);
    else if (problems.some(({ kind }) => kind === "switchyard")) {
      state.why = "The notes are back, but Switchyard couldn't start itself again. Type docker restart switchyard in a terminal on the computer it runs on, on Linux with sudo in front.";
    }
  });
}
