import { answer, bodyOf, forOwner, nameOfOwner, Refusal } from "@/agent/lib/core/route";
import { changeSettings, getSettings } from "@/agent/lib/core/settings";
import { withSystemSession } from "@/agent/lib/dokploy";
import { moveProject } from "@/agent/lib/walls/move";
import { availableNetworks } from "@/agent/lib/walls/networks";
import { readWalls } from "@/agent/lib/walls/state";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = (request: Request) => forOwner(request, async () => {
  const at = Date.now();
  const [projects, networks] = await Promise.all([readWalls(), withSystemSession(availableNetworks)]);
  return answer({ at, newProjects: getSettings("walls").newProjects, canMove: networks !== null, projects });
});

/** For new projects only: the others stay as they are. */
export const PATCH = (request: Request) => forOwner(request, async () => {
  const { newProjects } = await bodyOf(request);
  if (typeof newProjects !== "boolean") throw new Refusal("Say whether new projects get a wall.");
  changeSettings("walls", { newProjects });
  return answer({ newProjects });
});

/** Puts a wall around a project, or takes it down. The answer comes at once, the work goes on. */
export const POST = (request: Request) => forOwner(request, async (owner) => {
  const { project, walled } = await bodyOf(request);
  if (typeof project !== "string" || !project || typeof walled !== "boolean") throw new Refusal("Say which project, and whether it gets a wall.");
  return answer({ job: await moveProject(project, walled, { kind: "owner", name: nameOfOwner(owner) }) }, 202);
});
