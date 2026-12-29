/** What this part does while nobody is looking. Called once, when the server starts. */
import "server-only";
import { cameBack } from "../assistant/engine";
import { finishActivity } from "../core/activity";
import { actAs, SYSTEM } from "../core/actor";
import { expireOld } from "../core/approvals";
import { all } from "../core/db";
import { isActiveGroup } from "../core/grouping";
import { hasSystemCredentials, withSystemSession } from "../dokploy";
import { classifyWorkspaceError } from "../workspace-error";
import { following } from "./calls";
import { look, loseSight } from "./deployments";

/** Somebody else can start a deployment at any time. */
const SELDOM_MS = 20_000;
/** Something runs, and a person may be waiting for its end. */
const OFTEN_MS = 3_000;
const SOON_MS = 1_000;
/** Dokploy locks out who knocks too often with a wrong password. */
const LONGEST_MS = 5 * 60_000;
/** Dokploy can be away for a moment, for example while it is updated: the end of a deployment will still be seen after that. */
const BLIND_MS = 5 * 60_000;

export function startActivity(): void {
  let timer: NodeJS.Timeout | undefined;
  let looking = false;
  let wanted = false;
  let problems = 0;
  let seenAt = Date.now();
  const next = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => void pass(), ms);
    timer.unref();
  };
  const see = async () => {
    try {
      const more = await withSystemSession(() => actAs(SYSTEM, look));
      seenAt = Date.now();
      return more;
    } catch (error) {
      if (Date.now() - seenAt >= BLIND_MS) loseSight();
      throw error;
    }
  };
  const pass = async () => {
    looking = true;
    wanted = false;
    let wait = SELDOM_MS;
    try {
      expireOld();
      following.active = hasSystemCredentials();
      if (!following.active) loseSight();
      else if (await see()) wait = OFTEN_MS;
      problems = 0;
    } catch (error) {
      if (++problems === 1) console.warn("[activity] can't see how deployments end:", error instanceof Error ? error.message : error);
      if (classifyWorkspaceError(error) !== "unreachable") wait = Math.min(SELDOM_MS * 2 ** (problems - 1), LONGEST_MS);
    }
    looking = false;
    next(wanted ? SOON_MS : wait);
  };
  following.wake = () => { if (looking) wanted = true; else next(SOON_MS); };
  next(0);
  closeInterrupted();
}

/**
 * Work that ran inside the old process is lost. A deployment goes on without it.
 * Either way nobody is left to tell a conversation what comes of it, as the
 * assistant has said there. An answer that is still open hears of it by itself.
 */
function closeInterrupted(): void {
  const open = all<{ id: string; at: number; title: string; goesOn: number; conversationId: string | null }>(`
    SELECT id, at, title, id IN (SELECT entry_id FROM deployments WHERE over = 0 AND entry_id IS NOT NULL) AS goesOn,
      CASE WHEN actor_kind = 'assistant' AND action <> 'assistant.give_to_coder' AND NOT EXISTS
        (SELECT 1 FROM messages WHERE messages.conversation_id = activity.conversation_id AND status = 'streaming' AND created_at <= at)
      THEN conversation_id END AS conversationId
    FROM activity WHERE result = 'waiting' ORDER BY id`);
  for (const { id, at, title, goesOn, conversationId } of open) {
    // The owner can start a kit before waking the assistant for the first time.
    if (isActiveGroup(id)) continue;
    if (!goesOn) finishActivity(id, { result: "failed", error: "Switchyard was restarted while this was running. Check whether it was done." });
    if (!conversationId) continue;
    const event = `Switchyard was restarted during this: “${title}”`;
    void cameBack(conversationId, at, { event, text: `${event}\nLook what came of it. Then tell the owner in one or two sentences.` });
  }
}
