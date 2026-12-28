/** What is wrong also goes to the owner's phone, if there is a notification channel in Dokploy. Without one, nothing happens and nothing is claimed. */
import "server-only";
import { recordActivity } from "../core/activity";
import { actAs, SYSTEM } from "../core/actor";
import { one, run } from "../core/db";
import { subscribe } from "../core/live";
import { Refusal } from "../core/route";
import type { Incident } from "../core/types";
import { canUseChannel, channelsFor, HOST_ORIGIN, listNotifications, notifyThrough, withSystemSession } from "../dokploy";
import { safeToSend } from "../gateway/redact";
import type { News } from "../watch-types";
import { every } from "./every";
import { getIncident, otherTimes } from "./incidents";

/**
 * What the owner was told about, by incident: whether its end is news for them.
 * "later": they still have to be told, and "end": that it is over. Dokploy or
 * the channel can be away just when it matters, as without memory or internet.
 * "again" and "end again": one try failed, and that is written down.
 * Survives a restart, beside the settings.
 */
const KEY = "watch.told";
type Told = Record<string, boolean | "later" | "again" | "end" | "end again">;
/** A channel that doesn't answer is tried again for this long. */
const TRY_FOR_MS = 3600_000;

function told(): Told {
  const row = one<{ value: string }>("SELECT value FROM settings WHERE key = ?", KEY);
  return row ? JSON.parse(row.value) as Told : {};
}

function remember(id: string, tellEnd: Told[string] | undefined): void {
  run(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    KEY, JSON.stringify({ ...told(), [id]: tellEnd }), Date.now(),
  );
}

/** For the owner. The answer of the channel itself may hold its secret address. */
function why(reason: string, again: boolean): string {
  if (reason === "no such channel") return "Dokploy has no channel with the name in SWITCHYARD_ALERT_NOTIFICATION.";
  if (/no webhook-deliverable channel/.test(reason)) return "Switchyard can't use this kind of channel yet. It can use Slack, Discord, Telegram, ntfy, Gotify and others.";
  const status = /^webhook (\d{3})/.exec(reason)?.[1];
  return `The channel ${status ? `answered with an error (${status})` : "didn't answer"}.${again ? " Switchyard tries again for an hour." : ""} You can test it in Dokploy, under Settings and Notifications.`;
}

const isOff = (): boolean => /^(0|false|off)$/i.test(process.env.SWITCHYARD_ALERTS ?? "");
/** Name or id of the one to use. Without it, the first that takes the message. */
const chosen = (): string | undefined => process.env.SWITCHYARD_ALERT_NOTIFICATION?.trim() || undefined;

/** Who trusts that they will be told has to be able to see whether they will. */
export async function whereNewsGo(): Promise<News> {
  const channels = channelsFor(await listNotifications(), chosen());
  const names = (usable: boolean) => channels.filter((one) => canUseChannel(one) === usable).map(({ name }) => name);
  return { names: names(true), others: names(false), off: isOff(), page: `${HOST_ORIGIN}/settings/notifications` };
}

/** Sends a message to see whether it arrives, and tells through which channel. */
export async function sendTest(): Promise<string> {
  const channels = channelsFor(await listNotifications(), chosen()).filter(canUseChannel);
  if (!channels.length) throw new Refusal("There is no channel yet.", 409);
  const result = await notifyThrough(channels, "Switchyard: This is a test. When something breaks, you hear it this way, and once more when it is over.");
  if (!result.sent) throw new Refusal(why(result.reason, false), 502);
  return result.name;
}

/** "again": it didn't get through, but it may in a while. `noted`: that is written down already. */
async function send(text: string, { title, target, since, noted }: { title: string; target: Incident["target"]; since: number; noted: boolean }): Promise<boolean | "again"> {
  if (isOff()) return false;
  const channels = await listNotifications();
  if (!channels.length) return false;
  const result = await notifyThrough(channels, `Switchyard: ${text}`, chosen());
  if (result.sent) {
    recordActivity({ actor: SYSTEM, action: "watch.notice", title: `Told you through “${result.name}”`, detail: title, target, result: "done" });
    return true;
  }
  const again = result.again && Date.now() - since < TRY_FOR_MS;
  if (!noted) recordActivity({ actor: SYSTEM, action: "watch.notice", title: "Couldn't send you a message", detail: `${title}. ${why(result.reason, again)}`, target, result: "failed" });
  return again && "again";
}

async function notice({ id, title, detail, target, state, closedAt, openedAt }: Incident): Promise<void> {
  const known = told()[id];
  if (closedAt) {
    const over = `Over: ${title}`;
    if (known === true) remember(id, "end");
    // It has begun again since. This waits in case nobody gets to hear about that before it is over, too.
    if (otherTimes(id).some(({ open }) => open)) return;
    const again = (known === true || known === "end" || known === "end again") && await send(over, { title: over, target, since: closedAt, noted: known === "end again" });
    if (known !== undefined) remember(id, again === "again" ? "end again" : undefined);
  } else if (state === "ignored") {
    if (known) remember(id, false);
  } else if (known === "later" || known === "again") {
    // Docker's reason can hold the whole command, and this goes through the servers of somebody else.
    const safe = await safeToSend(detail);
    const sent = await send(safe ? `${title}. ${safe}` : `${title}.`, { title, target, since: openedAt, noted: known === "again" });
    remember(id, sent);
    if (sent === true) for (const before of otherTimes(id)) if (before.id in told()) remember(before.id, undefined);
  }
}

export function startNotices(): void {
  const startedAt = Date.now();
  // One after the other, or "over" could arrive before the trouble.
  let line = Promise.resolve();
  let complained = false;
  const tell = (incident: Incident) => {
    line = line.then(() => actAs(SYSTEM, () => withSystemSession(() => notice(incident)))).then(() => { complained = false; }, (error) => {
      if (!complained) console.warn("[watch] couldn't ask Dokploy for its notification channels:", error instanceof Error ? error.message : error);
      complained = true;
    });
  };
  subscribe((event) => {
    if (event.type !== "incident") return;
    const { id, openedAt, closedAt } = event.incident;
    // At once, because Switchyard itself can end before it is this one's turn.
    if (!closedAt && openedAt >= startedAt && told()[id] === undefined) remember(id, "later");
    tell(event.incident);
  });
  /** For how many minutes the channel hasn't answered. One that is only slow gets the message at every try, so there are fewer and fewer. */
  const waited = new Map<string, number>();
  every(60_000, "messages that wait", async () => {
    for (const [id, known] of Object.entries(told())) {
      const incident = getIncident(id);
      const minutes = (waited.get(`${id} ${known}`) ?? 0) + 1;
      if (!incident) remember(id, undefined);
      else if (known === "later" || (incident.closedAt && known !== "end again")) tell(incident);
      else if (known === "again" || known === "end again") {
        waited.set(`${id} ${known}`, minutes);
        if (Number.isInteger(Math.log2(minutes))) tell(incident);
      }
    }
    await line;
  });
}
