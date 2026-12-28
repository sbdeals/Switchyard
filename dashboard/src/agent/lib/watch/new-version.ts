/** What changed last, if it can be taken back: the most likely reason, and a small model doesn't ask for it by itself. */
import "server-only";
import { moment } from "../backup/words";
import { listActivity } from "../core/activity";
import { Refusal } from "../core/route";
import type { Incident } from "../core/types";
import { newestDeployment } from "../deployment-commit";
import { withSystemSession } from "../dokploy";
import { deployedAt } from "./apps";
import { watch } from "./memory";

const HOUR = 60 * 60_000;

/** For the assistant. Empty: there was no new version, or nothing to go back to. */
export async function aboutNewVersion({ target, openedAt }: Incident): Promise<string> {
  const service = watch().apps.get(target?.id ?? "")?.service;
  const newest = newestDeployment(service?.deployments ?? []), at = service ? deployedAt(service) : 0;
  if (!service || !newest || !at || openedAt - at > 24 * HOUR) return "";
  // This one was the step back: what came before it is the one that went wrong.
  if (listActivity({ targetId: service.id, since: Date.parse(newest.createdAt) }).some(({ action }) => /roll_?back/i.test(action))) return "";
  const { whatCameBefore } = await import("../gateway/tools/change");
  try {
    await withSystemSession(() => whatCameBefore(service));
  } catch (error) {
    if (!(error instanceof Refusal)) console.warn("[watch] is there a version before?", error instanceof Error ? error.message : error);
    return "";
  }
  return [
    `A new version of "${service.name}" went online on ${moment(at)}, ${openedAt - at < HOUR ? "shortly " : ""}before this began. The version before it is still here.`,
    "If the new one could be the reason, call roll_back now: it puts the version before back and checks it. If it can't be the reason, find out why with your tools.",
    "At the end, say in two or three plain sentences what went wrong, with the reason from the log, and what you did.",
  ].join(" ");
}
