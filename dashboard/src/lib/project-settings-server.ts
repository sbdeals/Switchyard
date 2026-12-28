import "server-only";

import { completeTeamProject, restoreTeamProject, retireTeamProject } from "./team/access";
import { request } from "./dokploy";
import { listRuntimeStates } from "./docker";
import {
  projectInventoryKey,
  projectResources,
  sortEnvironments,
  validateEnvironmentName,
  validateProjectDeletion,
  validateProjectDetails,
  type ProjectResource,
  type ProjectSettings,
} from "./project-settings";

// Dokploy v0.30.10 project.one includes these summaries, without DB credentials.
const resourceTypes = [
  ["applications", "application", "applicationId", "delete"],
  ["compose", "compose", "composeId", "delete"],
  ["postgres", "postgres", "postgresId", "remove"],
  ["mysql", "mysql", "mysqlId", "remove"],
  ["mariadb", "mariadb", "mariadbId", "remove"],
  ["mongo", "mongo", "mongoId", "remove"],
  ["redis", "redis", "redisId", "remove"],
  ["libsql", "libsql", "libsqlId", "remove"],
] as const;

type ResourceSummary = Record<string, string>;
type EnvironmentSummary = {
  environmentId: string;
  name: string;
  isDefault: boolean;
} & Partial<Record<(typeof resourceTypes)[number][0], ResourceSummary[]>>;
interface ProjectSummary {
  projectId: string;
  organizationId?: string;
  name: string;
  description?: string | null;
  environments: EnvironmentSummary[];
}

async function ownedProject(projectId: string) {
  // Always use the caller's fresh project.all, never the system probe session.
  const projects = await request<ProjectSummary[]>("project.all");
  const matches = projects.filter(project => project.projectId === projectId);
  if (matches.length !== 1) throw new Error("Project not found or access denied.");
  return matches[0];
}

export async function getProjectSettings(projectId: string): Promise<ProjectSettings> {
  return (await projectSnapshot(projectId)).settings;
}

async function projectMembership(projectId: string) {
  const listed = await ownedProject(projectId);
  const [project, member] = await Promise.all([
    request<ProjectSummary>(`project.one?projectId=${encodeURIComponent(projectId)}`),
    request<{ role: string; organizationId?: string; activeOrganizationId?: string }>("user.get"),
  ]);
  if (project?.projectId !== projectId) throw new Error("Project not found or access denied.");
  // Older Dokploy versions can omit the organization on project summaries.
  // Bind every supplied ID to the same explicit organization membership.
  const org = member?.organizationId;
  const organizationId = typeof org === "string" && /^[\w-]{1,128}$/.test(org) &&
    [member.activeOrganizationId, listed.organizationId, project.organizationId].every(id => id === undefined || id === org)
    ? org : undefined;
  const canDelete = !!organizationId && (member.role === "owner" || member.role === "admin");
  return { project, organizationId, canDelete };
}

async function projectSnapshot(projectId: string) {
  const { project, organizationId, canDelete } = await projectMembership(projectId);
  const result: ProjectSettings = {
    projectId: project.projectId,
    name: project.name,
    description: project.description ?? "",
    // Members' inventories may hide services that project.remove would delete.
    canDelete,
    environments: sortEnvironments(project.environments).map((environment) => ({
      environmentId: environment.environmentId,
      name: environment.name,
      isDefault: environment.isDefault,
      services: resourceTypes.flatMap(([collection, kind, idKey]) =>
        (environment[collection] ?? []).map((service) => ({
          id: service[idKey],
          name: service.name ?? service[idKey],
          kind,
          appName: service.appName ?? "",
          status: (kind === "compose" ? service.composeStatus : service.applicationStatus) ?? "idle",
        })),
      ),
    })),
  };
  const remoteServices = new Set(project.environments.flatMap((environment) =>
    resourceTypes.flatMap(([collection]) => (environment[collection] ?? [])
      .filter((service) => service.serverId)
      .map((service) => service.appName)),
  ));
  try {
    const runtime = await listRuntimeStates();
    for (const environment of result.environments) {
      for (const service of environment.services) {
        if (!service.appName || remoteServices.has(service.appName)) continue;
        const states = service.kind === "compose" ? runtime.compose : runtime.swarm;
        if (states.has(service.appName)) service.running = states.get(service.appName)!.includes("running");
      }
    }
  } catch {
    // Without the Docker socket the confirmation uses Dokploy's deploy status.
  }
  return { settings: result, organizationId };
}

export async function updateProjectSettings(projectId: string, name: string, description: string): Promise<void> {
  const error = validateProjectDetails(name, description);
  if (error) throw new Error(error);
  await ownedProject(projectId);
  await request("project.update", { method: "POST", body: { projectId, name: name.trim(), description } });
}

export async function updateProjectEnvironment(environmentId: string, name: string): Promise<void> {
  const projects = await request<ProjectSummary[]>("project.all");
  const environment = projects.flatMap((project) => project.environments)
    .find((candidate) => candidate.environmentId === environmentId);
  if (!environment) throw new Error("Environment not found or access denied.");
  const error = validateEnvironmentName(environment, name);
  if (error) throw new Error(error);
  await request("environment.update", { method: "POST", body: { environmentId, name: name.trim() } });
}

/**
 * Use Dokploy's own cleanup for each service. project.remove would only delete
 * the database records in v0.30.10, and environment.remove refuses services.
 */
async function removeServices(services: ProjectResource[]): Promise<void> {
  for (const service of services) {
    const [, kind, idKey, procedure] = resourceTypes.find(([, kind]) => kind === service.kind)!;
    await request(`${kind}.${procedure}`, {
      method: "POST",
      body: { [idKey]: service.id, ...(kind === "compose" ? { deleteVolumes: false } : {}) },
    });
  }
}

/** `reviewed` holds the ids of the services that the user agreed to delete. */
export async function deleteProjectEnvironment(environmentId: string, reviewed: string[]): Promise<void> {
  const hasEnvironment = (project: Pick<ProjectSummary, "environments">) =>
    project.environments.some((candidate) => candidate.environmentId === environmentId);
  const owner = (await request<ProjectSummary[]>("project.all")).find(hasEnvironment);
  const project = owner && await getProjectSettings(owner.projectId);
  const environment = project?.environments.find((candidate) => candidate.environmentId === environmentId);
  if (!environment) throw new Error("Environment not found in this workspace.");
  if (environment.isDefault) {
    throw new Error("A project keeps its default environment. Delete the services in it, or the whole project.");
  }
  if (environment.services.length && !project!.canDelete) {
    throw new Error("Only organization owners and admins can delete an environment with services because members may not see every service.");
  }
  const unseen = environment.services.find((service) => !reviewed.includes(service.id));
  if (unseen) {
    throw new Error(`Nothing was deleted: the environment also contains "${unseen.name}", which wasn't on this page. Reload it, or delete that service in Dokploy first.`);
  }
  await removeServices(environment.services);
  await request("environment.remove", { method: "POST", body: { environmentId } });
}

export async function deleteProjectSettings(
  projectId: string,
  typedName: string,
  selectedProjectId: string | null,
  acknowledged: boolean,
  reviewedInventory: string,
): Promise<void> {
  const { settings: project, organizationId } = await projectSnapshot(projectId);
  if (!organizationId) throw new Error("Cannot verify the project organization.");
  const error = validateProjectDeletion(project, typedName, selectedProjectId, acknowledged);
  if (error) throw new Error(error);
  if (projectInventoryKey(project) !== reviewedInventory) {
    throw new Error("Project services changed. Review the list and confirm deletion again.");
  }

  // Only the caller that acquired this fence may release it on failure.
  const operation = await retireTeamProject(organizationId, projectId);
  try {
    await removeServices(projectResources(project));
    const { settings: remaining, organizationId: currentOrg } = await projectSnapshot(projectId);
    if (currentOrg !== organizationId) throw new Error("Cannot verify the project organization.");
    const confirmationError = validateProjectDeletion(remaining, typedName, selectedProjectId, acknowledged);
    if (confirmationError) throw new Error(confirmationError);
    if (projectResources(remaining).length) {
      throw new Error("Project services changed during deletion. Review the remaining services and try again.");
    }
    await request("project.remove", { method: "POST", body: { projectId } });
  } catch (failure) {
    // An interrupted removal may already have committed. Reopen only for
    // new grants after a fresh check of both the project and the caller.
    const current = await projectMembership(projectId).catch(() => undefined);
    if (current?.organizationId === organizationId && current.canDelete) {
      await restoreTeamProject(organizationId, projectId, operation).catch(() => {
        // Leave access closed if storage is unavailable. Keep the original failure.
      });
    }
    throw failure;
  }
  // The removal has committed. A failed metadata cleanup must never retry
  // deletion or lift the fence.
  await completeTeamProject(organizationId, projectId, operation).catch(() => undefined);
}
