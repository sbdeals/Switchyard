/** The nightly copy, and what the copies need when Switchyard starts. */
import "server-only";
import { ownContainer } from "../containers";
import { actAs, SYSTEM } from "../core/actor";
import { jobEnd } from "../core/jobs";
import { forgetFormerOwners } from "../core/owner";
import { changeSettings, getSettings } from "../core/settings";
import { attempts } from "./copies";
import { isDue, nextDue } from "./when";
import { zoneOfOwner } from "./words";
import { isBusy, makeCopy, pickUp } from "./work";

const EVERY_MS = 60_000;
/** After the computer was switched on its apps need a while, and a database that isn't up yet can't give its data. */
const SETTLED_S = 300;

/** How long somebody who isn't an owner anymore may still count as one if Dokploy breaks: such a person may put copies back. */
const OWNERS_MS = 5 * 60_000;

interface Clock { timer?: NodeJS.Timeout; busy: boolean; looked: boolean; asked?: number }
const g = globalThis as unknown as { __switchyardCopyClock?: Clock };
const clock = (g.__switchyardCopyClock ??= { busy: false, looked: false });

function due(now: number): boolean {
  const { on, hour, since } = getSettings("backup");
  return isDue({ now, on, hour, zone: zoneOfOwner(), since, attempts: attempts() });
}

/** When the next one is made. Null: they are switched off. */
export function nextCopy(now = Date.now()): number | null {
  const { on, hour } = getSettings("backup");
  return !on ? null : due(now) ? now : nextDue(now, hour, zoneOfOwner());
}

/** Without an answer, what Dokploy said before counts, and it is asked again a minute later. */
async function askForOwners(): Promise<void> {
  if (Date.now() - (clock.asked ?? 0) < OWNERS_MS) return;
  const { asked } = clock;
  clock.asked = Date.now();
  await forgetFormerOwners().catch(() => { clock.asked = asked; });
}

async function beat(): Promise<void> {
  void askForOwners();
  if (clock.busy) return;
  clock.busy = true;
  try {
    if (!clock.looked) {
      await pickUp();
      clock.looked = true;
    }
    // Outside of a container somebody is working on Switchyard itself: nobody expects copies from that.
    if (isBusy() || process.uptime() < SETTLED_S || !due(Date.now()) || !(await ownContainer())) return;
    await jobEnd(actAs(SYSTEM, () => makeCopy("night")).id);
  } catch (error) {
    console.warn("[backup]", error instanceof Error ? error.message : error);
  } finally {
    clock.busy = false;
  }
}

export function startBackup(): void {
  if (clock.timer) return;
  if (!getSettings("backup").since) changeSettings("backup", { since: Date.now() });
  clock.timer = setInterval(() => void beat(), EVERY_MS);
  clock.timer.unref();
  void beat();
}
