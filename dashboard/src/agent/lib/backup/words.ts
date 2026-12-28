/** What the backup program says, in the owner's words. */
import "server-only";
import { SEE_LOG } from "../core/route";
import { getSettings } from "../core/settings";
import type { Ended } from "./helper";
import type { Heard } from "./told";

/** The clock that the hour of the nightly copy is about. */
export const zoneOfOwner = (): string =>
  getSettings("backup").timezone || getSettings("assistant").timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;

/** "December 25, 3:00 AM", on the owner's clock. */
export function moment(at: number, now = Date.now(), zone = zoneOfOwner()): string {
  const year = (time: number) => new Date(time).getUTCFullYear();
  const [day, time] = [{ day: "numeric", month: "long", ...(year(at) === year(now) ? {} : { year: "numeric" }) }, { hour: "numeric", minute: "2-digit" }]
    .map((fields) => new Intl.DateTimeFormat("en-US", { ...fields, timeZone: zone } as Intl.DateTimeFormatOptions).format(at));
  // Before "AM" stands a space that only looks like a usual one.
  return `${day}, ${time}`.replace(/\s/g, " ");
}

export function size(bytes: number): string {
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1000;
  let unit = 0;
  while (value >= 999.5 && unit < units.length - 1) { value /= 1000; unit++; }
  return `${value >= 10 ? Math.round(value) : Math.max(0.1, Number(value.toFixed(1)))} ${units[unit]}`;
}

/** Parts of a copy that are no app. */
export const SETTINGS = "the settings of all your apps";
export const NOTES = "Switchyard's own notes";
export const SECRETS = "what Dokploy needs on another computer";

export const atStart = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** “Shop”, “Blog” and “Notes” */
export function list(names: readonly string[]): string {
  const quoted = names.map((name) => ([NOTES, SETTINGS, SECRETS].includes(name) ? name : `“${name}”`));
  return quoted.length < 2 ? quoted.join("") : `${quoted.slice(0, -1).join(", ")} and ${quoted.at(-1)}`;
}

/** Why these can't be put back alone. */
export const besideWords = (names: readonly string[]): string =>
  `What ${list(names)} ${names.length > 1 ? "save is in the folders beside their compose files" : "saves is in the folder beside its compose file"} (../files). That only comes back when everything is put back.`;

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);
const says = (text: string) => (text ? ` The computer says: ${sentence(text)}` : "");

/** How a program ended that said nothing about it. */
function ending(code: number): string {
  if (code === 143) return "It was stopped before it was done.";
  // Killed, or gone together with Docker.
  if (code === 137 || code === 255) return "It was cut off in the middle. That happens when the computer is switched off or runs out of memory.";
  return `It ended in the middle. ${SEE_LOG}`;
}

export const NO_DOCKER = "Docker, the program that runs everything here, didn't answer. Try again in a few minutes.";

/** Why no copy came of it. */
export function whyNoCopy({ heard: { failed }, code }: Ended, folder: string): string {
  const [first = "", second = "", third = ""] = failed?.about ?? [];
  switch (failed?.what) {
    case "room": return Number(first)
      ? `There isn't enough room for a copy: it needs up to ${size(Number(first))}, ${size(Number(second))} are free, and ${size(Number(third))} of them have to stay free. Keep fewer copies, make room, or choose a folder on another disk.`
      : "The disk was getting full while the copy was made, so it was stopped and what was there of it is gone again. Keep fewer copies, make room, or choose a folder on another disk.";
    case "folder": return `Switchyard can't write into ${folder}.${says(first)}`;
    case "gone": return `The copies aren't in ${folder} anymore. Is its disk plugged in? If you emptied it yourself, choose the folder again.`;
    case "docker": return `${NO_DOCKER}${says(first)}`;
    case "nothing": return "There is nothing to copy.";
    case "half": return `Something from before isn't finished, and has to be first.${says(first)}`;
    default: return ending(code);
  }
}

/** Why something isn't back. `name`: what the owner calls the part it stopped at. */
export function whyNotBack({ heard: { failed, changed, settings, unfinished }, code }: { heard: Pick<Heard, "failed" | "changed" | "settings" | "unfinished">; code: number }, nameOf: (part: string) => string): string {
  const [first = "", second = "", third = ""] = failed?.about ?? [];
  const same = unfinished ? "Not everything is back yet." : settings.length ? `Only the settings of ${list(settings.map(nameOf))} are back, not what was saved in ${settings.length > 1 ? "them" : "it"}.` : "Nothing was changed.";
  switch (failed?.what) {
    case "nocopy": return `This copy isn't there anymore. ${same}`;
    case "broken": return `This copy is damaged. ${same} Take another one.`;
    case "room": return `There isn't enough room: opened, the copy needs up to ${size(Number(first))}, ${size(Number(second))} are free, and ${size(Number(third))} of them have to stay free. ${same}`;
    case "off": return `Not everything could be switched off. ${same}${says(first)}`;
    case "settings": return `The settings of “${nameOf(first)}” couldn't be put back.${says(second)}`;
    case "part": return `“${nameOf(first)}” couldn't be put back. ${same}${says(second)}`;
    case "cut": return `The power went off while everything was being put back. ${same}`;
    case "dokploy": return `What was saved is back, but Dokploy, the program that runs your apps, doesn't start with it. ${same}`;
    case "gone": return `The folder with the copies is empty. Is its disk plugged in? ${same}`;
    case "docker": return `${NO_DOCKER}${says(first)}`;
    case "half": return changed ? `The files are back, but not everything could be switched on again.${says(first)}` : `Something from before isn't finished, and has to be first. ${same}${says(first)}`;
    default: return changed && !unfinished ? "The files are back, but it ended before everything was switched on again." : `${ending(code)} ${same}`;
  }
}

/** What it is busy with. `nameOf` knows the owner's words for an app, or for a part of the copy if nobody says whose it is. */
export function busyWith({ doing, copy }: Heard, nameOf: (app: string) => string): string {
  if (!doing) return copy ? "Checking whether there is enough room" : "";
  const names = (doing.owner || doing.name).split(",").filter(Boolean).map(nameOf);
  const who = [...new Set(names)].join(", ");
  switch (doing.what) {
    case "dokploy": return "The settings of all apps";
    case "test files": return "Checking that nothing is damaged";
    case "test database": return `Opening ${who} to test it`;
    case "test volume": return `Testing ${who}`;
    case "ground": return "Getting ready";
    case "settings": return `The settings of ${who}`;
    case "off": return "Switching off";
    case "on": return "Switching on again";
    case "app": return `Starting ${nameOf(doing.owner)}`;
    case "switchyard": return "Switchyard itself";
    default: return who;
  }
}

/** How much of it is done. Copying is the first six tenths of making a copy, testing the rest. */
export const shareMade = ({ made, bytes, need, done, tests }: Heard): number =>
  (made ? 0.6 + 0.4 * Math.min(1, Math.max(0, tests - 1) / (done + 1)) : need ? 0.6 * Math.min(1, bytes / need) : 0);
