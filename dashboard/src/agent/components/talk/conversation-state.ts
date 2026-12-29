import type { Approval, Conversation, LiveEvent, Message, Step } from "@/agent/lib/core/types";

/**
 * Bring the news into what the page shows. `earlier`: there are more messages in front of these.
 * null: the page missed something, so it has to load the conversation again.
 */
export function applyLive(messages: readonly Message[], conversationId: string, event: LiveEvent, earlier = false): Message[] | null {
  // Further back than the page goes. In front of these it would hide that something is missing in between.
  const about = event.type === "message" ? event.message.id : event.type === "delta" || event.type === "step" ? event.messageId : null;
  if (earlier && about !== null && messages.length > 0 && about < messages[0].id) return messages as Message[];
  if (event.type === "message") {
    if (event.message.conversationId !== conversationId) return messages as Message[];
    const known = messages.findIndex((message) => message.id === event.message.id);
    if (known >= 0) return messages.with(known, event.message);
    // Ids sort by time: something older that arrives late still goes to its place.
    const next = messages.findIndex((message) => message.id > event.message.id);
    return next < 0 ? [...messages, event.message] : messages.toSpliced(next, 0, event.message);
  }
  if (event.type !== "delta" && event.type !== "step") return messages as Message[];
  if (event.conversationId !== conversationId) return messages as Message[];
  const index = messages.findIndex((message) => message.id === event.messageId);
  if (index < 0) return null;
  const message = messages[index];
  if (event.type === "step") {
    const at = message.steps.findIndex((step) => step.id === event.step.id);
    return messages.with(index, { ...message, steps: at < 0 ? [...message.steps, event.step] : message.steps.with(at, event.step) });
  }
  if (event.at > message.content.length) return null;
  // It was already in what the page loaded.
  const fresh = event.text.slice(message.content.length - event.at);
  return fresh ? messages.with(index, { ...message, content: message.content + fresh }) : (messages as Message[]);
}

/** Some messages of a conversation. `earlier`: there are more in front of them. */
interface Page { messages: Message[]; earlier: boolean }

/** A conversation on the screen. */
export interface Shown extends Page { conversation: Conversation; approvals: Approval[] }

export const pendingApproval = ({ status }: Approval) => status === "waiting" || status === "approved";

/** A fast action can finish over the live connection before the reply to the OK arrives. */
export function updatedApprovals(list: Approval[], approval: Approval): Approval[] {
  const at = list.findIndex(({ id }) => id === approval.id);
  if (at < 0) return [...list, approval];
  if (approval.status === "waiting" || !pendingApproval(list[at])) return list;
  return list.with(at, approval);
}

export const withApproval = <T extends Shown>(shown: T, approval: Approval): T =>
  approval.actor.conversationId === shown.conversation.id ? { ...shown, approvals: updatedApprovals(shown.approvals, approval) } : shown;

/** The news, whatever they are about. null: something is missing before them, so the page has to load the conversation again. */
export function applyNews<T extends Shown>(shown: T, event: LiveEvent): T | null {
  const { id } = shown.conversation;
  if (event.type === "conversation") return event.conversation.id === id ? { ...shown, conversation: event.conversation } : shown;
  // Another assistant can wait for an OK as well, and so can another conversation.
  if (event.type === "approval") return withApproval(shown, event.approval);
  const messages = applyLive(shown.messages, id, event, shown.earlier);
  return messages && (messages === shown.messages ? shown : { ...shown, messages });
}

/** What was loaded, with everything that the page heard while it was on its way. */
export const caughtUp = <T extends Shown>(loaded: T, news: readonly LiveEvent[]): T => news.reduce((shown, event) => applyNews(shown, event) ?? shown, loaded);

/** What was said further back comes in front of what the page shows. */
export function further<T extends Page>(shown: T, back: Page): T {
  const first = shown.messages[0]?.id ?? "";
  return { ...shown, messages: [...back.messages.filter(({ id }) => id < first), ...shown.messages], earlier: back.earlier };
}

/** The newest messages came again. What the page showed in front of them stays, unless something could be missing in between. */
export const reloaded = <T extends Page>(shown: Page, newest: T): T =>
  shown.messages.some(({ id }) => id === newest.messages[0]?.id) ? further(newest, shown) : newest;

/** What the owner can send once more: a question whose answer didn't work out. Under a notice or a planned task nobody asked, and an older order stays done. */
export function toAskAgain(messages: readonly Message[]): string | null {
  const [question, answer] = messages.slice(-2);
  return question?.role === "owner" && answer?.role === "assistant" && (answer.status === "failed" || answer.status === "stopped") ? question.content : null;
}

/** An OK can come long after the answer that asked for it has ended. Then the card knows more than the step. */
export function settled(step: Step, approvals: ReadonlyMap<string, Approval>): Step {
  const approval = step.state === "waiting" && step.approvalId ? approvals.get(step.approvalId) : undefined;
  if (!approval || approval.status === "waiting") return step;
  const { status, decidedAt, result } = approval;
  if (status === "approved") return { ...step, state: "running", startedAt: decidedAt ?? step.startedAt };
  const [state, title] = status === "done" || status === "failed" ? [status, result ?? step.title] : ["refused" as const, step.title];
  return { ...step, state, title };
}

/** A step, and what was done for it. Only a helper has something in it. */
/** What stands there until an answer comes. A brain on a small computer reads for minutes, and a broken one says nothing at all. */
export function stillThinking({ createdAt, steps }: Pick<Message, "createdAt" | "steps">, now: number): { text: string; long: boolean } {
  const since = Math.max(createdAt, ...steps.map(({ startedAt, ms }) => startedAt + (ms ?? 0)));
  const minutes = Math.floor((now - since) / 60_000);
  return { text: minutes < 1 ? "Thinking" : `Thinking for ${minutes === 1 ? "a minute" : `${minutes} minutes`}`, long: minutes >= 2 };
}

export interface Line { step: Step; inside: Step[] }

/** Everything that a helper does stands under the helper. */
export function linesOf(steps: readonly Step[]): Line[] {
  const lines = steps.filter(({ id, helper }) => !helper || helper === id).map((step): Line => ({ step, inside: [] }));
  for (const step of steps) if (step.helper && step.helper !== step.id) lines.find((line) => line.step.id === step.helper)?.inside.push(step);
  return lines;
}

export const goesOn = ({ step, inside }: Line): boolean => [step, ...inside].some(({ state }) => state === "running" || state === "waiting");
