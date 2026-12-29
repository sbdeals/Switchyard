/** Everything that is the same for each new app: its name, its project, its address, and whether you are asked first. */
import "server-only";
import { Refusal } from "../core/route";
import type { Actor } from "../core/types";
import { autoDetectAppBuilder } from "../builder-auto";
import { resolveDefaultGitBranch } from "../dockerfile-detection";
import {
  correctImagePort, createApplication, createProject, ensureAutoDomain, setAppDockerSource, setAppGitSource, type Service,
} from "../dokploy";
import { whoReaches } from "../walls/state";
import { namesOf } from "../walls/words";
import { deployAndCheck } from "./deploy";
import { addressFor, reachWords } from "./places";
import type { PlanWithStamp, ToolContext, ToolResult } from "./types";
import { changeVariables } from "./variables";
import { allowedProjects, findApp, findProject, forgetWorkspace, plainName, visible } from "./workspace";

const USUAL_PROJECT = "My Project";

export const PROJECT = {
  type: "string", description: "Use the exact project name when the user specifies one or when multiple projects are possible.", maxLength: 80,
} as const;

export function checkNewName(name: string): string {
  const plain = name.trim();
  if (!/[\p{L}\p{N}]/u.test(plain) || /[\u0000-\u001f<>"`$\\/]/.test(plain)) {
    throw new Refusal(`"${plain.slice(0, 60)}" can't be a name. Use a few letters, like "opening hours".`);
  }
  return plain;
}

/** Without an app of the same name. Two apps called "shop" are how the wrong one gets deleted. */
export async function freeName(name: string, actor: Actor): Promise<string> {
  const wanted = checkNewName(name);
  const taken = (await visible(actor)).services.find((service) => plainName(service.name) === plainName(wanted));
  if (taken) throw new Refusal(`There already is an app called "${taken.name}". Choose another name, or change that one.`);
  return wanted;
}

/** What an assistant writes that has no project in mind. */
const NO_PROJECT = new Set(["default", "main", "none", "usual", "production", "switchyard", "dokploy", "my-project"]);
async function projectFor(words: string | undefined, actor: Actor): ReturnType<typeof findProject> {
  const plain = plainName(words ?? "");
  const none = NO_PROJECT.has(plain) && !(await visible(actor)).projects.some(({ name }) => plainName(name) === plain);
  return findProject(none ? undefined : words, actor);
}

/**
 * The app that gets a new version under this name. Null: there is none, so it will be a new app.
 * One in another project than the one that was named is somebody else's work: it is never replaced.
 */
export async function earlierApp(name: string, project: string | undefined, actor: Actor): Promise<Service | null> {
  const wanted = plainName(checkNewName(name));
  const found = (await visible(actor, { maxAgeMs: 0 })).services.filter((service) => plainName(service.name) === wanted);
  if (!found.length) return null;
  const place = project?.trim() ? await projectFor(project, actor) : null;
  const there = place ? found.filter(({ projectId }) => projectId === place.projectId) : found;
  // Not a database or a stack of the same name, if there is an app, too.
  const apps = there.filter(({ kind }) => kind === "application"), meant = apps.length ? apps : there;
  if (meant.length === 1) return meant[0];
  const projects = [...new Set((meant.length ? meant : found).map(({ projectName }) => `"${projectName}"`))];
  const where = `in the project${projects.length > 1 ? "s" : ""} ${namesOf(projects)}`;
  if (!meant.length) throw new Refusal(`There already is an app called "${found[0].name}", ${where}. Choose another name, or leave the project out to change that one.`);
  throw new Refusal(`There are ${meant.length} apps called "${meant[0].name}", ${where}. ${projects.length > 1 ? "Say in which project" : "Choose another name"}.`);
}

/** The project that a new app goes into. Null: into the first one, which isn't there yet. */
async function projectForNewApp(project: string | undefined, actor: Actor): ReturnType<typeof findProject> {
  const place = await projectFor(project, actor);
  if (place) return place;
  const { projects } = await visible(actor);
  if (projects.length) throw new Refusal(`Say in which project: ${projects.map(({ name }) => `"${name}"`).join(", ")}.`);
  // It wouldn't see the new one.
  if (allowedProjects(actor) !== "all") throw new Refusal("The projects that you may work in are gone. Ask the owner to let you into another one, in Switchyard under Settings.");
  return null;
}

/** Where a new app goes. The very first one also makes the first project. */
export async function placeForNewApp(project: string | undefined, actor: Actor): Promise<{ environmentId: string }> {
  const place = await projectForNewApp(project, actor);
  if (place) return place;
  await createProject(USUAL_PROJECT);
  forgetWorkspace();
  return (await findProject(USUAL_PROJECT, actor))!;
}

interface NewAppPlan {
  name: string;
  project?: string;
  actor: Actor;
  /** "Start the image nginx:alpine" */
  what: string;
  /** False: it gets no address. */
  open?: boolean;
  /** `more` says through which port of this computer people get in. */
  opens?: boolean;
  more?: string[];
}

/**
 * On a computer that the internet can reach, a new app with an address is
 * public from its first second. So that is a question for the owner.
 */
export async function planForNewApp({ name, project, actor, what, open = true, opens, more = [] }: NewAppPlan): Promise<PlanWithStamp> {
  const wanted = await freeName(name, actor);
  const place = await projectForNewApp(project, actor);
  const address = open ? await addressFor(wanted) : null;
  const isPublic = address?.reach === "internet";
  return {
    title: `${isPublic ? "Put" : "Add"} “${wanted}” ${isPublic ? "on the internet" : ""}`.trim(),
    lines: [
      what, `In the project ${place?.name ?? USUAL_PROJECT}`,
      address ? `Give it an address. ${reachWords[address.reach]}` : `Without an address${opens ? "" : `: only ${await whoReaches(place?.projectId)} can reach it`}`,
      ...more,
    ],
    ...(isPublic ? { why: "Anybody who knows the address can open it.", verb: "Put it online" } : { verb: "Add it" }),
    risk: isPublic ? "danger" : "change", final: isPublic,
  };
}

interface NewImageApp {
  name: string;
  image: string;
  environmentId: string;
  /** For the owner's line: "Put opening hours online". */
  title: string;
  /** The port inside, if somebody knows it. */
  port?: number;
  open?: boolean;
  variables?: Record<string, string>;
  /** Before its first start: files, folders. */
  before?: (service: Service) => Promise<void>;
  next?: string;
}

/** Give it an address, unless it should stay private. Returns the port that was only a guess. */
export async function openUp(id: string, name: string, port?: number, dockerfilePort?: number): Promise<number | null> {
  const { host, https, certificateType } = await addressFor(name);
  const given = await ensureAutoDomain(id, port, dockerfilePort, { host, https, certificateType });
  return port === undefined ? given?.port ?? null : null;
}

export async function addImageApp({ name, image, environmentId, title, port, open = true, variables, before, next }: NewImageApp, context: ToolContext): Promise<ToolResult> {
  context.note("Setting it up");
  const id = await createApplication(name, environmentId);
  await setAppDockerSource(id, image);
  forgetWorkspace();
  const service = await findApp(id, context.actor, { maxAgeMs: 0 });
  if (variables) await changeVariables(service, { set: variables });
  await before?.(service);
  const guess = open ? await openUp(id, name, port) : null;
  return deployAndCheck(service, context, {
    title, next,
    // Now the image is here and says itself which port it uses.
    settle: async () => { if (guess) await correctImagePort(id, guess, 0.05); },
  });
}

interface NewGitApp {
  name: string;
  url: string;
  branch?: string;
  folder?: string;
  environmentId: string;
  title: string;
  port?: number;
  open?: boolean;
  variables?: Record<string, string>;
}

export async function addGitApp({ name, url, branch, folder = "/", environmentId, title, port, open = true, variables }: NewGitApp, context: ToolContext): Promise<ToolResult> {
  context.note("Looking at the source");
  const id = await createApplication(name, environmentId);
  const deadline = Date.now() + 8_000;
  const found = branch ? null : await resolveDefaultGitBranch(url, undefined, deadline);
  await setAppGitSource(id, url, branch ?? (found?.status === "resolved" ? found.branch : "main"), folder);
  const dockerfilePort = await autoDetectAppBuilder(id, true, {
    deadline, ...(found?.status === "failed" ? { defaultBranchError: found.reason } : {}),
  });
  forgetWorkspace();
  const service = await findApp(id, context.actor, { maxAgeMs: 0 });
  if (variables) await changeVariables(service, { set: variables });
  if (open) await openUp(id, name, port, dockerfilePort);
  return deployAndCheck(service, context, { title });
}
