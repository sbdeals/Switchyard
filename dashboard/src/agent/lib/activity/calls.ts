/** Deployments that Switchyard asked for, remembered until it is known how they ended. */
import "server-only";
import { run } from "../core/db";

/**
 * Who looks how they end (start.ts). Without somebody who does, because
 * Switchyard has no sign-in of its own, a line in the activity list must neither
 * promise an end nor claim one.
 */
const g = globalThis as unknown as { __switchyardFollowing?: { active: boolean; wake(): void } };
export const following = (g.__switchyardFollowing ??= { active: false, wake: () => {} });

/** The end of a line whose real one nobody could see. */
export const UNSEEN = { result: "unknown", error: "It was started, but Switchyard couldn't see how it ended. Open the app to look." } as const;

export function rememberCall(call: {
  serviceId: string;
  calledAt: number;
  /** What Dokploy will call it in its list. */
  title: string;
  /** The line to finish. Null: another one tells how it ends. */
  entryId: string | null;
}): void {
  run("INSERT INTO deployments (service_id, called_at, title, entry_id) VALUES (?, ?, ?, ?)", call.serviceId, call.calledAt, call.title, call.entryId);
  following.wake();
}
