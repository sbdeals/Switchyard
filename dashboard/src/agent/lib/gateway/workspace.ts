/** What there is, as far as this assistant may see it, and finding the app it means. */
import "server-only";
import { one } from "../core/db";
import { actAs } from "../core/actor";
import { Refusal } from "../core/route";
import { getSettings } from "../core/settings";
import type { Actor, Target } from "../core/types";
import { loadWorkspace, withSystemSession, type AppDomain, type ProjectNode, type Service } from "../dokploy";
import { resolveServiceState, serviceLabel } from "../service-meta";

interface Workspace { services: Service[]; projects: ProjectNode[] }

const FRESH_MS = 3_000;
/** `at`: when the answer came. Infinity while it is on its way. */
const g = globalThis as unknown as { __switchyardWorkspace?: { at: number; loading: Promise<Workspace> } };

/**
 * Everything, with Switchyard's own rights. Loading it takes a second or two,
 * and on a busy computer much longer, so calls in quick succession share one
 * answer. `maxAgeMs` 0 always loads.
 */
export function systemWorkspace({ maxAgeMs = FRESH_MS } = {}): Promise<Workspace> {
  const last = g.__switchyardWorkspace;
  if (last && maxAgeMs > 0 && Date.now() - last.at < maxAgeMs) return last.loading;
  const loading = actAs({ kind: "system", name: "Switchyard" }, () => withSystemSession(() => loadWorkspace()));
  const entry = { at: Infinity, loading };
  g.__switchyardWorkspace = entry;
  loading.then(() => { entry.at = Date.now(); }, () => { if (g.__switchyardWorkspace === entry) g.__switchyardWorkspace = undefined; });
  return loading;
}

/** After a change: the next look must not see the old state. */
export function forgetWorkspace(): void {
  g.__switchyardWorkspace = undefined;
}

/** The projects this assistant may work in: ids, or "all". */
export function allowedProjects(actor: Actor): "all" | readonly string[] {
  if (actor.kind === "assistant") return getSettings("assistant").projects;
  if (actor.kind !== "agent") return "all";
  const key = one<{ projects: string }>("SELECT projects FROM agent_keys WHERE id = ? AND revoked_at IS NULL", actor.keyId ?? "");
  if (!key) throw new Refusal(`The key of ${actor.name} was taken back.`);
  return JSON.parse(key.projects) as "all" | string[];
}

const mayUse = (actor: Actor) => {
  const allowed = allowedProjects(actor);
  return (projectId: string) => allowed === "all" || allowed.includes(projectId);
};

/** Projects that aren't allowed don't exist for this assistant, also not in messages. */
export async function visible(actor: Actor, options?: { maxAgeMs?: number }): Promise<Workspace> {
  const { services, projects } = await systemWorkspace(options);
  const may = mayUse(actor);
  return { services: services.filter(({ projectId }) => may(projectId)), projects: projects.filter(({ projectId }) => may(projectId)) };
}

/** "Opening Hours" and "opening-hours" are the same name to a person. */
export const plainName = (name: string): string => name.trim().toLowerCase().replace(/^["“'`]+|["”'`]+$/g, "").replace(/[\s_-]+/g, "-");
const fullName = (service: Service) => `${service.projectName}/${service.name}`;
/** As the list of apps shows it. Small models take all of that for the name, and repeat it to the owner. */
export const listedName = (service: Service): string => (service.kind === "database" ? `${service.name} (${serviceLabel(service)})` : service.name);

function closest(wanted: string, services: Service[]): Service[] {
  return services.filter(({ name }) => {
    const other = plainName(name);
    return other.includes(wanted) || wanted.includes(other);
  }).slice(0, 3);
}

/**
 * The one app with this name. A name that only looks similar is never taken:
 * "delete shop" must not reach shop-staging.
 */
export async function findApp(words: string, actor: Actor, options?: { maxAgeMs?: number }): Promise<Service> {
  const { services } = await visible(actor, options);
  const slash = words.indexOf("/");
  const [project, wanted] = slash > 0 ? [plainName(words.slice(0, slash)), plainName(words.slice(slash + 1))] : [null, plainName(words)];
  const found = services.filter((service) =>
    service.id === words.trim() ||
    ([service.name, service.appName, listedName(service)].some((name) => plainName(name) === wanted) && (!project || plainName(service.projectName) === project)));
  if (found.length === 1) return found[0];
  if (found.length > 1) {
    throw new Refusal(`There are ${found.length} apps with this name. Say which one: ${found.map((service) => `"${fullName(service)}"`).join(" or ")}.`);
  }
  const near = closest(wanted, services);
  const names = (list: Service[]) => list.map(({ name }) => `"${name}"`).join(", ");
  throw new Refusal(`There is no app called "${words.trim().slice(0, 80)}". ${
    near.length ? `Did you mean ${names(near)}? Then call this again with that name.` : services.length ? `The apps are: ${names(services.slice(0, 40))}.` : "There are no apps yet."}`);
}

export const targetOf = (service: Service): Target => ({
  kind: service.kind, id: service.id, name: service.name, project: service.projectName,
});

/** The project somebody means. Without a name: the only one, or the one called "My Project". */
export async function findProject(words: string | undefined, actor: Actor): Promise<{ projectId: string; name: string; environmentId: string } | null> {
  const { projects } = await visible(actor);
  const place = (project: ProjectNode) => {
    const environment = project.environments.find(({ isDefault }) => isDefault) ?? project.environments[0];
    if (!environment) throw new Refusal(`The project "${project.name}" has no place for apps yet.`);
    return { projectId: project.projectId, name: project.name, environmentId: environment.environmentId };
  };
  if (!words?.trim()) {
    const usual = projects.length === 1 ? projects[0] : projects.find(({ name }) => name === "My Project");
    return usual ? place(usual) : null;
  }
  const project = projects.find(({ name, projectId }) => plainName(name) === plainName(words) || projectId === words.trim());
  if (project) return place(project);
  throw new Refusal(`There is no project called "${words.trim().slice(0, 80)}". ${
    projects.length ? `The projects are: ${projects.map(({ name }) => `"${name}"`).join(", ")}. ` : ""}Leave the project out for the usual one.`);
}

export interface AppState {
  /** A person can use it right now, as far as Docker knows. */
  up: boolean;
  busy: boolean;
  /** Nobody wants it to run now. An app that keeps crashing isn't up, but it isn't off either. */
  off: boolean;
  /** "running", "stopped", "NOT RUNNING, although it should be" */
  words: string;
}

export function stateOf(service: Service): AppState {
  const { runtime } = service;
  const state = resolveServiceState(service.status, runtime, service);
  const words: Record<string, string> = {
    // Without an answer from Docker only the last deployment is known.
    running: runtime ? "running" : service.serverId ? "deployed on another server, so whether it runs is UNKNOWN here" : "deployed, but whether it runs is UNKNOWN right now",
    degraded: `only partly running (${runtime?.running} of ${runtime?.total} ${runtime?.missing ? `parts, without ${runtime.missing.join(", ")}` : "copies"})`,
    checking: "starting, but not ready yet", deploying: "being deployed right now", queued: "waiting to be deployed",
    stopped: "stopped", idle: "never deployed", error: "its last deployment failed", "not-running": "NOT RUNNING, although it should be",
  };
  return {
    up: state === "running" || state === "degraded",
    busy: state === "deploying" || state === "queued" || state === "checking",
    off: state === "stopped" || state === "idle",
    words: words[state] ?? state,
  };
}

/** The addresses people can open, the best first. */
export function domainsOf(service: Service): AppDomain[] {
  if (service.kind === "database") return [];
  return service.domains.filter(({ off }) => !off).sort((a, b) => Number(b.https) - Number(a.https));
}
