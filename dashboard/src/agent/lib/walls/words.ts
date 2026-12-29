/** How Switchyard speaks about walls, on its pages and to an assistant. */
import type { ProjectWall } from "./types";

export const namesOf = (names: readonly string[]): string => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

export const isClosed = ({ state, gaps }: ProjectWall): boolean => state === "walled" && !gaps.length;

export const stateWords = ({ state, gaps }: ProjectWall): string => ({
  walled: gaps.length ? "walled off, with a gap" : "walled off", open: "open to the others", partly: "half done", empty: "nothing in it yet",
})[state];

/** How a move is called while it runs. By this the page also knows where it was going. */
export const moving = (name: string, walled: boolean): string => (walled ? `Putting a wall around ${name}` : `Taking the wall around ${name} down`);

const WHY: Record<ProjectWall["gaps"][number]["free"], string> = {
  network: "uses a network that isn't its own, so no wall holds it.",
  docker: "may steer everything on this computer, so no wall holds it.",
  remote: "runs on another computer, and walls only stand on this one.",
  guest: "belongs to another project now, but still stands behind this wall. Deploy it again, and it moves.",
};

/** What somebody who counts on the wall has to know. */
export function notesOn({ state, joins, outside, gaps, doors }: ProjectWall): string[] {
  if (state === "empty") return [joins ? "What you put in it starts behind a wall." : "What you put in it is open to the others."];
  if (state === "open") return [];
  return [
    ...(state === "partly" ? [`Other projects still reach ${namesOf(outside)}.`] : []),
    ...gaps.map(({ app, free }) => `${app} ${WHY[free]}`),
    // Without a number it stands in the gaps already.
    ...doors.filter(({ port }) => port !== null).map(({ app, port }) => `There is a way around the wall: port ${port} of this computer is open and leads straight to ${app}.`),
  ];
}

/** The same in whole sentences, for whoever doesn't see the page. */
export function inSentences(wall: ProjectWall): string {
  const state = { walled: `${wall.name} is ${stateWords(wall)}.`, open: `${wall.name} is open to the other projects.`, partly: `The wall around ${wall.name} is only half done.`, empty: `There is nothing in ${wall.name} yet.` };
  return [state[wall.state], ...notesOn(wall)].join(" ");
}
