/** Takes a part of a kit off again, with what is in it or without. */
import "server-only";
import { refreshTools } from "../assistant/runtime";
import { removeVolume } from "../containers";
import { actAs } from "../core/actor";
import { asOneAction } from "../core/grouping";
import { runningJob, startJob } from "../core/jobs";
import { publish } from "../core/live";
import { Refusal } from "../core/route";
import type { Actor, Job } from "../core/types";
import { removeProject, request, withSystemSession, type Service } from "../dokploy";
import { forgetWorkspace, systemWorkspace } from "../gateway/workspace";
import { KIT_IDS, KITS, PARTS, type KitId, type PartId } from "./catalogue";
import { closeUpload } from "./films-in";
import { oneAtATime } from "./install";
import { appOf, changeKit, changePart, kitState, partState } from "./state";

/** With `data` everything that is in it goes too, and nobody can get it back. Folders of this computer are never touched. */
export function removeParts(parts: PartId[], { data }: { data: boolean }, by: Actor): Job {
  const { kit } = PARTS[parts[0]];
  oneAtATime(kit);
  const theirs = parts.find((part) => partState(part)?.where === "elsewhere");
  if (theirs) throw new Refusal(`${PARTS[theirs].app} isn't here. It is connected, and can be disconnected.`);
  const names = parts.map((part) => PARTS[part].app).join(" and ");
  const [are, them] = parts.length > 1 ? ["are", "them"] : ["is", "it"];
  return startJob({ kind: "kit", subject: kit, title: `Taking ${names} off` }, async () => {
    await withSystemSession(() => actAs(by, () => asOneAction({
      actor: by, action: "kit.remove", title: `Took ${names} off, ${data ? `with everything in ${them}` : `and kept what is in ${them}`}`, target: { kind: "kit", id: kit, name: KITS[kit].name },
    }, async () => {
      for (const part of parts) await removePart(part, data);
      await removeEmptyProject(kit);
    })));
    publish({ type: "apps" });
    await refreshTools();
    return data ? `${names} ${are} gone, with everything that was in ${them}` : `${names} ${are} off. What is in ${them} is still on this computer`;
  });
}

async function removePart(part: PartId, data: boolean): Promise<void> {
  // First out of the assistant's hands: whatever happens next, it doesn't work with half of an app.
  if (partState(part)) changePart(part, { state: "making" });
  if (part === "films") await closeUpload();
  const app = appOf(part, (await systemWorkspace({ maxAgeMs: 0 })).services);
  if (app) await request("compose.delete", { method: "POST", body: { composeId: app.id, deleteVolumes: data } });
  forgetWorkspace();
  changePart(part, null);
  if (data) for (const volume of PARTS[part].volumes) await removeVolume(volume);
}

/** The project was made for the kit. When nothing is left in it, it goes too. */
async function removeEmptyProject(kit: KitId): Promise<void> {
  const { projectId, parts } = kitState(kit);
  if (!projectId || Object.values(parts).some((part) => part.where === "here")) return;
  const { services, projects } = await systemWorkspace({ maxAgeMs: 0 });
  if (services.some((service) => service.projectId === projectId)) return;
  if (projects.some((project) => project.projectId === projectId)) await removeProject(projectId);
  forgetWorkspace();
  changeKit(kit, (now) => { now.projectId = null; });
}

/**
 * The owner can remove these apps in the yard like any other, and whole
 * projects too. Then they are gone here as well, and with them what the
 * assistant can do. Gives the apps that are there now, if any kit is.
 */
export async function noticeRemoved(): Promise<Service[]> {
  const before = KIT_IDS.map((kit) => ({ kit, working: runningJob("kit", kit), ...kitState(kit) })).filter(({ projectId, parts }) => projectId || Object.keys(parts).length);
  if (!before.length) return [];
  const { services, projects } = await systemWorkspace({ maxAgeMs: 0 });
  let changed = false;
  for (const { kit, working, projectId, parts } of before) {
    // The work may also have begun while the list was on its way.
    if (working || runningJob("kit", kit)) continue;
    for (const part of KITS[kit].parts) {
      const state = parts[part];
      if (state?.where !== "here" || !state.composeId || services.some(({ id }) => id === state.composeId)) continue;
      changePart(part, null);
      changed = true;
    }
    if (projectId && !projects.some((project) => project.projectId === projectId)) changeKit(kit, (now) => { now.projectId = null; });
  }
  if (changed) void refreshTools();
  return services;
}
