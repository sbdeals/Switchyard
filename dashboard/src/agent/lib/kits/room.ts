/** Whether a kit fits on this computer, in words. The page asks again whenever a part is chosen or left out. */
import type { PartId } from "./catalogue";
import type { Room } from "./types";

const GB = 1024 ** 3;
export const inGb = (bytes: number) => `${(bytes / GB).toFixed(bytes < 10 * GB ? 1 : 0)} GB`;

/** What these parts take together. */
export function sizeOf({ needs }: Room, parts: readonly PartId[]): { disk: number; memory: number } {
  const all = parts.flatMap((part) => needs[part] ?? []);
  return { disk: all.reduce((sum, { disk }) => sum + disk, 0), memory: all.reduce((sum, { memory }) => sum + memory, 0) };
}

/** `problem`: why they can't be set up now. `warning`: what to know before. */
export function roomWords(room: Room, parts: readonly PartId[]): { problem: string; warning: string } {
  const { free, possible } = room;
  if (!possible) return { problem: "A Mac or Windows computer keeps its apps in a closed box, so lamps and televisions at home can't be reached from there. If you have one of these apps on another computer, connect it.", warning: "" };
  const { disk, memory } = sizeOf(room, parts);
  // Some room has to stay: a full disk stops every app.
  const full = free.disk !== null && free.disk < disk + GB;
  return {
    problem: !full ? "" : `${disk ? `This needs ${inGb(disk)} of disk space, and 1 GB more has to stay free. Only ${inGb(free.disk!)} are free now.` : `Only ${inGb(free.disk!)} of disk space are free, and 1 GB has to stay free.`} Make room first${parts.length > 1 ? ", or leave a part out" : ""}.`,
    warning: free.memory < memory ? `Only ${inGb(free.memory)} of memory are free. It will work, but other apps may become slow.` : "",
  };
}
