/** What an assistant can do with walls. */
import "server-only";
import { jobEnd, listJobs } from "../core/jobs";
import { Refusal } from "../core/route";
import type { Actor, Target } from "../core/types";
import { tool } from "../gateway/registry";
import type { ToolResult } from "../gateway/types";
import { findProject } from "../gateway/workspace";
import { moveProject, planMove } from "./move";
import { readWalls } from "./state";
import type { ProjectWall } from "./types";
import { inSentences } from "./words";

/** How long an answer may take. A big project takes longer; then the conversation hears about it later. */
const PATIENCE_MS = 4 * 60_000;

async function find(words: string, actor: Actor): Promise<ProjectWall> {
  const project = await findProject(words, actor);
  const wall = project && (await readWalls()).find(({ id }) => id === project.projectId);
  if (!wall) throw new Refusal(`There is no project "${words}".`);
  return wall;
}

const targetOf = ({ id, name }: ProjectWall): Target => ({ kind: "project", id, name });

const wallProject = tool<{ project: string; walled: boolean }>({
  name: "wall_project", title: "Put a wall around a project", risk: "danger", advanced: true,
  description: "Keeps the apps of a project to themselves, so apps in other projects can't reach them or their databases. Its pages stay open to visitors and go on running. With walled: false the wall comes down.",
  input: {
    type: "object", required: ["project", "walled"],
    properties: {
      project: { type: "string", description: "Its name", maxLength: 80 },
      walled: { type: "boolean", description: "true: put the wall up. false: take it down" },
    },
  },
  doing: ({ project, walled }) => (walled ? `Putting a wall around ${project}` : `Taking the wall around ${project} down`),
  async plan({ project, walled }, { actor }) {
    const wall = await find(project, actor);
    const isThere = wall.state === "empty" ? wall.joins === walled : wall.state === (walled ? "walled" : "open");
    if (isThere) throw new Refusal(`Nothing to do. ${inSentences(wall)}`);
    const { lines, loses, time } = await planMove(wall.id, walled);
    const lost = Object.values(loses);
    return {
      title: walled ? `Put a wall around “${wall.name}”` : `Take the wall around “${wall.name}” down`, target: targetOf(wall),
      // Taking protection away is for the owner to decide.
      risk: walled && !lost.length ? "change" : "danger", verb: walled ? "Put it up" : "Take it down", lines: [...lines, ...lost, time],
      ...(lost.length ? { final: true, why: "Nobody can bring back what gets lost. To keep it, say no and give the app storage first." } : {}),
      // How long it takes can change until they answer, and what exactly an app has saved.
      stamp: JSON.stringify([wall.id, walled, lines, Object.keys(loses)]),
    };
  },
  async run({ project, walled }, context) {
    const wall = await find(project, context.actor);
    const target = targetOf(wall);
    const title = walled ? `Put a wall around ${wall.name}` : `Took the wall around ${wall.name} down`;
    const job = await moveProject(wall.id, walled, context.actor);
    const work = jobEnd(job.id).then(async (end): Promise<ToolResult> => {
      const now = (await readWalls()).find(({ id }) => id === wall.id);
      if (end?.state === "failed") return { ok: false, target, summary: end.error ?? title, text: `${now?.state === (walled ? "walled" : "open") ? "NOT WORKING:" : "NOT DONE."} ${end.error}` };
      const said = now ? inSentences(now) : "";
      if (end?.state !== "done") return { ok: false, target, summary: `${title}: stopped halfway`, text: `NOT DONE. The owner stopped it. ${said}` };
      return { ok: true, target, summary: title, text: `DONE. ${said}` };
    });
    const follow = setInterval(() => context.note(listJobs().find(({ id }) => id === job.id)?.note ?? ""), 1_000);
    const inTime = await Promise.race([work, new Promise<null>((resolve) => setTimeout(resolve, PATIENCE_MS, null).unref())]).finally(() => clearInterval(follow));
    if (inTime) return inTime;
    context.later(work);
    return {
      ok: true, target, summary: `${title}: still at it`,
      text: "STILL MOVING. This project is big. Tell the owner that you will say when it is done, and stop here. Switchyard tells you as soon as it is.",
    };
  },
});

export const wallsTools = [wallProject];
