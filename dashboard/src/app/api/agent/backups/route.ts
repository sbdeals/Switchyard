import { actAs } from "@/agent/lib/core/actor";
import { recordActivity } from "@/agent/lib/core/activity";
import { answer, bodyOf, forOwner, nameOfOwner, Refusal } from "@/agent/lib/core/route";
import { changeSettings, getSettings, type Settings } from "@/agent/lib/core/settings";
import { said } from "@/agent/lib/assistant/when";
import { lastFailure, listCopies, viewOf } from "@/agent/lib/backup/copies";
import { checkFolder, placeOf } from "@/agent/lib/backup/place";
import { nextCopy } from "@/agent/lib/backup/start";
import type { BackupsAnswer } from "@/agent/lib/backup/types";
import { unkeptOf } from "@/agent/lib/backup/unkept";
import { isZone } from "@/agent/lib/backup/when";
import { zoneOfOwner } from "@/agent/lib/backup/words";
import { folderSeen, judge, makeCopy, tryFolder, unfinishedNow } from "@/agent/lib/backup/work";
import { systemWorkspace } from "@/agent/lib/gateway/workspace";
import { readDisk } from "@/agent/lib/watch/machine";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function everything(): Promise<BackupsAnswer> {
  const { on, hour, keep, folder, timezone } = getSettings("backup");
  const [{ shown, chosen, hidden }, services] = await Promise.all([
    placeOf(folder), systemWorkspace({ maxAgeMs: 15_000 }).then((all) => all.services, () => null),
  ]);
  const seen = folderSeen();
  // The folder was looked at when Switchyard started, or for the last copy. On this computer's own disk, the room is from now.
  const now = seen?.disk === "same" ? await readDisk().catch(() => null) : null;
  return {
    settings: { on, hour, keep, folder }, zone: zoneOfOwner(), zoneChosen: Boolean(timezone || getSettings("assistant").timezone), next: nextCopy(),
    place: { shown, chosen, hidden, disk: seen?.disk ?? "unknown", free: now ? now.total - now.used : seen?.free ?? null, size: seen?.size ?? null },
    copies: listCopies().map((copy) => viewOf(copy, services)), unkept: unkeptOf(services ?? []), unfinished: unfinishedNow(), failed: lastFailure(),
  };
}

/** Also while Dokploy doesn't answer: a copy may be what makes it well again. */
export const GET = (request: Request) => forOwner(request, async () => answer(await everything()), { lastKnown: true });

/** Make one now. */
export const POST = (request: Request) => forOwner(request, (owner) =>
  answer({ job: actAs({ kind: "owner", name: nameOfOwner(owner) }, () => makeCopy("owner")) }, 202));

const whole = (value: unknown, from: number, to: number, what: string): number => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < from || value > to) throw new Refusal(`${what} has to be a whole number from ${from} to ${to}.`);
  return value;
};

export const PATCH = (request: Request) => forOwner(request, async (owner) => {
  const body = await bodyOf(request);
  const before = getSettings("backup");
  const change: Partial<Settings["backup"]> = {};
  const told: string[] = [];

  if (body.on !== undefined) {
    if (typeof body.on !== "boolean") throw new Refusal("Say on or off.");
    change.on = body.on;
    if (body.on !== before.on) told.push(body.on ? "Switched the nightly copies on" : "Switched the nightly copies off");
  }
  if (body.hour !== undefined) {
    change.hour = whole(body.hour, 0, 23, "The hour");
    if (change.hour !== before.hour) told.push(`Copies are made at ${said(`${change.hour}:00`)} now`);
  }
  if (body.keep !== undefined) {
    change.keep = whole(body.keep, 1, 60, "How many to keep");
    if (change.keep !== before.keep) told.push(`The last ${change.keep} copies are kept now`);
  }
  if (body.timezone !== undefined) {
    if (!isZone(body.timezone)) throw new Refusal("Switchyard doesn't know this time zone.");
    change.timezone = body.timezone;
  }
  if (body.folder !== undefined) {
    if (typeof body.folder !== "string") throw new Refusal("Give the path of the folder.");
    change.folder = checkFolder(body.folder);
    if (change.folder !== before.folder) {
      await tryFolder(change.folder);
      told.push(`Copies go to ${(await placeOf(change.folder)).shown} now`);
    }
  }
  // Nobody missed a copy at an hour, or on a clock, that was only chosen now.
  if ((change.on && !before.on) || (change.hour ?? before.hour) !== before.hour || (change.timezone ?? before.timezone) !== before.timezone) change.since = Date.now();
  changeSettings("backup", change);
  for (const title of told) recordActivity({ actor: { kind: "owner", name: nameOfOwner(owner) }, action: "backup.settings", title, result: "done" });
  if (change.on !== undefined) await judge();
  return answer(await everything());
});
