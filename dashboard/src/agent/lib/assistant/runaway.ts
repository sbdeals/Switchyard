/** Something in the assistant's computer takes so much room that it has to be stopped. Whoever began it hears why. */
import "server-only";
import { boxState } from "../containers";
import { listJobs } from "../core/jobs";
import { CODERS } from "./coder-list";
import { sayWhy } from "./coders";
import { conversationOf } from "./conversations";
import { happened, onlyBusy, stopAnswer } from "./engine";
import { ASSISTANT, ASSISTANT_USER, HELPER_WORKSPACE, WORKSPACE } from "./home";
import * as programs from "./programs";
import type { Work } from "./programs";
import type { CoderId } from "./types";

export const atWork = async (): Promise<Work[]> => ((await boxState(ASSISTANT))?.running ? programs.atWork() : []);

const jobOf = ({ kind, id }: Work) => (kind === "job" ? listJobs().find((job) => job.id === id) : undefined);

/** "Claude Code", or null for a program of the assistant's or in a terminal. */
export const nameOf = (work: Work): string | null => CODERS[jobOf(work)?.subject as CoderId]?.name ?? null;

/** Both know the work folder by another name, and the owner by none. */
export const inWorkspace = (path: string): string => [WORKSPACE, HELPER_WORKSPACE].reduce((rest, folder) => (rest.startsWith(`${folder}/`) ? rest.slice(folder.length + 1) : rest), path);

/** The engine gives the programs of its code tool no name. While something goes on in only one conversation, they are of that one. */
const talkOf = ({ kind, id, user }: Work): string | null =>
  kind === "talk" ? conversationOf(id) : kind === "unknown" && user === String(ASSISTANT_USER) ? onlyBusy() : null;

/**
 * `again`: it couldn't be ended the last time, and was told already.
 * `conversationId`: where it is told. Null: nobody knows where it came from.
 */
export async function stopRunaway(work: Work, { title, detail, again }: { title: string; detail: (ended: boolean) => string; again: boolean }): Promise<{ ended: boolean; conversationId: string | null }> {
  const job = jobOf(work);
  // Its report says it, in the conversation that it came from.
  if (job) sayWhy(job.id, `${title}. ${detail(true)}`);
  const conversationId = talkOf(work);
  // Otherwise the assistant would go on with the next step, or begin the same thing again.
  const [ended] = await Promise.all([programs.endWork(work), conversationId && stopAnswer(conversationId)]);
  if (conversationId && (ended || !again)) {
    const event = `${title}. ${detail(ended)}`;
    await happened(conversationId, {
      event,
      text: `${event}\n“${work.program}” was started in ${work.folder}. Look at what it has left there and remove what nobody needs. Don't start it again without a limit. Then say in one or two plain sentences what happened.`,
    });
  }
  return { ended, conversationId: conversationId ?? job?.conversationId ?? null };
}
