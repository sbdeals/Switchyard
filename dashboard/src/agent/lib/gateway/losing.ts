/** What an app would lose stands on the card or in the question of the page, and what it has lost in the answer. */
import "server-only";
import type { Service } from "../dokploy";
import { keepsContainers, whatGetsLost, whatIsGone, type Change, type Loss } from "../loss";
import { namesOf } from "../walls/words";
import type { PlanWithStamp, ToolResult } from "./types";

/** Only stands on a card if it is known. */
export const STAYS = "Its data stays";

export const placesOf = ({ places, more }: Pick<Loss, "places" | "more">): string => namesOf([...places, ...(more ? [`${more} more`] : [])]);

/** Without the period at its end. */
export const lossWords = (loss: Loss, goes = "gets lost", who = "it"): string => loss.state === "something" ? `What ${who} has saved in ${placesOf(loss)} ${goes}`
  : `What ${who} has saved outside of its storage ${goes}. Switchyard couldn't find out whether there is something`;

/** There is no undo for it, so the owner is always asked. `except`: folders that are taken along into their storage. */
export async function withLoss(service: Service, change: Change, plan: PlanWithStamp, except?: readonly string[]): Promise<PlanWithStamp> {
  const loss = await whatGetsLost(service, change, except);
  const asks = loss.state !== "nothing";
  const lines = plan.lines.filter((line) => line !== STAYS || !(asks || loss.early));
  // An app goes on writing while its owner thinks about it. They agreed to losing what is there, not to a list of files.
  const stamp = JSON.stringify([plan.stamp ?? plan.lines, asks]);
  if (!asks) return { ...plan, lines, stamp };
  return {
    ...plan, stamp, risk: "danger", final: true,
    lines: [...lines, lossWords(loss, change === "remove" ? "goes with it" : keepsContainers(service) ? "can get lost" : "gets lost")],
    why: [plan.why?.trim().replace(/[^.!?]$/, "$&."), ...(change === "remove" ? [] : ["Nobody can bring back what gets lost.", howToKeep(service, except)])].filter(Boolean).join(" "),
  };
}

/** For a page, which asks before it goes on. For "remove" it is one more thing in the list of what is deleted. Null: nothing gets lost. */
export async function lossOnPage(service: Service, change: Change, except?: readonly string[]): Promise<string | null> {
  const loss = await whatGetsLost(service, change, except);
  if (loss.state === "nothing") return null;
  if (change === "remove") return loss.state === "something" ? `What it has saved in ${placesOf(loss)}` : "Whatever it has saved outside of its storage";
  const { name, kind, serverId } = service;
  return [
    loss.state === "something" ? `${lossWords(loss, keepsContainers(service) ? "can get lost" : "gets lost", name)}, and nobody can bring it back.`
      : `If ${name} has saved something outside of its storage, that gets lost, and nobody can bring it back. Switchyard couldn't find out whether it has.`,
    ...(serverId ? [] : [kind === "compose" ? "To keep it, cancel and copy it out of the app first."
      : except ? "To keep it as well, cancel and add its folder to the path, with a space between them."
        : "To keep it, cancel and give it storage first, under Volumes & mounts."]),
  ].join(" ");
}

function howToKeep({ kind, serverId }: Service, except?: readonly string[]): string {
  if (serverId) return "";
  return kind === "compose" ? "To keep it, say no and copy it out of the app first."
    : except ? "To keep it as well, say no and ask for storage for all of these folders at once."
      : "To keep it, say no and give it storage first: ask for that, or use Volumes & mounts on the app's page.";
}

export async function withWhatIsGone(result: ToolResult, service: Service, before: Loss): Promise<ToolResult> {
  const loss = await whatIsGone(service, before);
  if (loss.state === "nothing") return result;
  if (loss.state === "unknown") return { ...result, text: `${result.text}\nIf it had saved something outside of its storage, that is gone. Switchyard couldn't find out.` };
  const gone = `What it had saved in ${placesOf(loss)} is gone`;
  return { ...result, text: `${result.text}\n${gone}. Tell the owner that, too.`, summary: `${result.summary}. ${gone}` };
}
