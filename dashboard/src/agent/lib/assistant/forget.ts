/**
 * A conversation that the owner deletes is gone everywhere: here at once, and in
 * the assistant's computer as soon as that is awake. What is left to do there
 * stands in the notebook (engine_sessions), so that a restart loses nothing.
 * Notes saved with this conversation go with it unless the owner chooses to keep them.
 */
import "server-only";
import { isBusy } from "../backup/work";
import { boxState } from "../containers";
import { SYSTEM } from "../core/actor";
import { all, leaveNoGaps, one, run } from "../core/db";
import { asOneAction } from "../core/grouping";
import { getSettings } from "../core/settings";
import { forgetFiles } from "./added";
import { wordsAndFiles } from "./added-line";
import { forgetJobs } from "./coders";
import { deleteConversation, forgetQuestions } from "./conversations";
import { isAnswering, leaveTalk } from "./engine";
import { ASSISTANT } from "./home";
import { programs } from "./programs";
import { forgetSession, isConnected, line, restartAssistant } from "./runtime";

/** After that long without a word, nobody minds when it is away for half a minute. */
const QUIET_MS = 10 * 60_000;

const g = globalThis as unknown as { __switchyardForget?: { now: Promise<void> | null; restartedAt: number } };
const state = (g.__switchyardForget ??= { now: null, restartedAt: 0 });

const complain = (error: unknown) => console.warn("[assistant] after a conversation was deleted:", error instanceof Error ? error.message : error);

/** What was added to this one and to no other, and when that was last. */
function filesOf(id: string): Map<string, number> {
  const files = new Map<string, number>();
  const named = all<{ here: number; content: string; at: number }>(
    "SELECT conversation_id = ? AS here, content, created_at AS at FROM messages WHERE role = 'owner' AND content LIKE '%[Added file: %' ORDER BY here DESC, at", id,
  );
  for (const { here, content, at } of named) for (const name of wordsAndFiles(content).files) if (here) files.set(name, at); else files.delete(name);
  return files;
}

export async function forgetConversation(id: string, keepMemories = false): Promise<void> {
  const files = filesOf(id);
  const stopped = leaveTalk(id);
  deleteConversation(id, keepMemories);
  // From here on it is gone. If the disk is full, for example, the page must not say otherwise.
  try { leaveNoGaps(); } catch (error) { complain(error); }
  await forgetFiles(files).catch(complain);
  void stopped.then(line).then(forgetRest).catch(complain);
}

/** In the assistant's computer. The clock of its tasks calls this all the time. */
export function forgetRest(): Promise<void> {
  return (state.now ??= rest().finally(() => { state.now = null; }));
}

async function rest(): Promise<void> {
  if (!getSettings("assistant").on || !isConnected()) return;
  const link = await line();
  forgetQuestions();
  // Also what a planned task has left there: each of its runs begins a new one.
  const left = all<{ ref: string; conversation: string | null }>(`
    SELECT s.ref, s.conversation_id AS conversation FROM engine_sessions s LEFT JOIN conversations c ON c.id = s.conversation_id
    WHERE s.forgotten_at IS NULL AND c.engine_ref IS NOT s.ref`);
  for (const { ref, conversation } of left) {
    // After a restart nobody else knows that this was to end, and the engine deletes nothing that it is still working on.
    await link.quiet(ref, [], new Set()).catch(() => {});
    if (!(await forgetSession(ref))) continue;
    // One of a task's is enough to know, once its conversation is deleted, that there are traces.
    run("DELETE FROM engine_sessions WHERE conversation_id = ? AND forgotten_at IS NOT NULL", conversation);
    run("UPDATE engine_sessions SET forgotten_at = ? WHERE ref = ?", Date.now(), ref);
  }
  await forgetJobs();
  await forgetTraces();
}

/** What the engine deletes stays in the gaps of its files, and only its next start can clean them (see engine-files.ts). A task's runs can wait for that. */
async function forgetTraces(): Promise<void> {
  const forgotten = one<{ at: number | null }>("SELECT MAX(forgotten_at) AS at FROM engine_sessions WHERE conversation_id IS NULL")!.at;
  if (forgotten === null) return;
  const startedAt = (await boxState(ASSISTANT))?.startedAt ?? 0;
  run("DELETE FROM engine_sessions WHERE forgotten_at < ?", startedAt);
  if (forgotten < startedAt) return;
  const talked = one<{ at: number | null }>("SELECT MAX(COALESCE(finished_at, created_at)) AS at FROM messages")!.at ?? 0;
  if (Date.now() - Math.max(forgotten, talked, state.restartedAt) < QUIET_MS || isAnswering() || isBusy() || (await programs()).length) return;
  state.restartedAt = Date.now();
  await asOneAction({ actor: SYSTEM, action: "assistant.restart", title: `Restarted ${getSettings("assistant").name}, to delete the last traces of a conversation` }, restartAssistant);
}
