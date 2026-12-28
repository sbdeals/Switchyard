/** The owner's choices about the assistant, checked and put into effect. */
import "server-only";
import { runningJob } from "../core/jobs";
import { Refusal } from "../core/route";
import { changeSettings, getSettings, type Settings } from "../core/settings";
import { agentNamed } from "../gateway/keys";
import { syncDoor } from "./door";
import { greet, stopEverything } from "./engine";
import { setPresence } from "./presence";
import { reckonAgain } from "./schedules";
import { isConnected, keepAssistant, refreshTools, sendAssistantHome, writeHome } from "./runtime";

type Assistant = Settings["assistant"];

const isTimezone = (zone: string): boolean => { try { new Intl.DateTimeFormat("en", { timeZone: zone }); return true; } catch { return false; } };

function text(value: unknown, what: string, longest: number): string {
  if (typeof value !== "string") throw new Refusal(`${what} is missing.`);
  const clean = value.trim().replace(/\s+/g, " ");
  if (clean.length > longest) throw new Refusal(`${what} is too long.`);
  // It becomes part of the assistant's instructions and of labels.
  if (/[^\p{L}\p{M}\p{N} .'’-]/u.test(clean)) throw new Refusal(`${what} can have letters, numbers, spaces and hyphens.`);
  return clean;
}

const READ: { [K in keyof Assistant]?: (value: unknown) => Assistant[K] } = {
  on: (value) => value === true,
  name: (value) => {
    const name = text(value, "The name", 24);
    if (!name) throw new Refusal("Give your assistant a name.");
    if (agentNamed(name)) throw new Refusal(`"${name}" is another assistant that works here. Choose a name you can tell apart.`);
    return name;
  },
  ownerName: (value) => text(value, "Your name", 40),
  care: (value) => {
    if (value === "everything" || value === "risky" || value === "final") return value;
    throw new Refusal("Choose how often it should ask you.");
  },
  projects: (value) => {
    if (value === "all") return value;
    if (Array.isArray(value) && value.every((id) => typeof id === "string")) return value as string[];
    throw new Refusal("Choose the projects it may work in.");
  },
  internet: (value) => value === true,
  watch: (value) => value === true,
  timezone: (value) => (typeof value === "string" && value && isTimezone(value) ? value : ""),
};

export async function changeAssistant(wanted: Record<string, unknown>): Promise<void> {
  if (runningJob("assistant")) throw new Refusal(`${getSettings("assistant").name} is being removed right now. Wait a moment until that is done.`, 409);
  const change: Partial<Assistant> = {};
  for (const [key, read] of Object.entries(READ)) {
    if (key in wanted) Object.assign(change, { [key]: (read as (value: unknown) => unknown)(wanted[key]) });
  }
  const before = getSettings("assistant");
  const now = changeSettings("assistant", change);
  if (now.timezone !== before.timezone || (now.on && !before.on)) reckonAgain();
  // The nightly copies go by this clock too, if they have none of their own. Nobody missed one on a clock that was only chosen now.
  if (now.timezone !== before.timezone && !getSettings("backup").timezone) changeSettings("backup", { since: Date.now() });
  if (before.on && !now.on) {
    setPresence("off");
    await stopEverything();
    // Unless it was switched on again meanwhile.
    if (!getSettings("assistant").on) await sendAssistantHome();
  } else if (now.on && !before.on) {
    setPresence("starting", "Getting ready");
    keepAssistant();
  } else if (now.on) await settle();
}

/** After a change of what it is or what it may do. The door first: closing it must not wait for anything. */
export async function settle(): Promise<void> {
  if (!isConnected()) return;
  await syncDoor();
  await writeHome();
  await refreshTools();
  // Its first brain may have come after it was switched on.
  void greet().catch(() => {});
}
