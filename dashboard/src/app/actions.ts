"use server";

import { unstable_rethrow } from "next/navigation";
import { after } from "next/server";
import { randomUUID } from "node:crypto";
import { aiEditorSource } from "@/lib/ai-service-key";
import { exclusive } from "@/lib/metadata-file";
import { canEditWorkspace } from "@/lib/workspace-access";
import {
  createDatabase,
  databaseAction,
  deployDatabaseImage,
  createProject,
  createEnvironment,
  listProjects,
  loadWorkspace,
  updateServiceNotes,
  getServiceEnvironment,
  getServiceWebhook,
  getServiceComposeFile,
  getServiceCommands,
  getApplicationSource,
  getDatabaseImage,
  requireServiceOwnership,
  saveEnvironment,
  updateDatabase,
  createApplication,
  setAppDockerSource,
  setAppGitSource,
  updateAppGitBranch,
  setAppAutoDeploy,
  matchesActiveOrganization,
  setAppGithubSource,
  listGithubProviders,
  listGithubRepositories,
  listGithubBranches,
  githubConnectUrl,
  type GithubProvider,
  type GithubRepository,
  type GithubBranch,
  applicationAction,
  updateApplication,
  saveApplicationEnvironment,
  createDomain,
  createComposeDomain,
  domainHttpsConfigured,
  ensureAutoDomain,
  correctImagePort,
  generateHostFor,
  updateDomain,
  deleteDomain,
  createRedirect,
  updateRedirect,
  deleteRedirect,
  createPort,
  deletePort,
  createSecurity,
  updateSecurity,
  deleteSecurity,
  assertApplicationAccess,
  createCompose,
  composeAction,
  updateComposeFile,
  saveComposeEnvironment,
  listTemplates,
  deployTemplate,
  listSchedules,
  createSchedule,
  updateSchedule,
  deleteSchedule,
  runSchedule,
  listScheduleExecutions,
  listMounts,
  createMount,
  updateMount,
  removeMount,
  request,
  type Action,
  type DatabasePatch,
  type ApplicationPatch,
  type HealthCheckSwarm,
  type BuildTypePatch,
  type DockerRegistryPatch,
  type DomainInput,
  type Engine,
  type DokployTemplate,
  type Schedule,
  type AppDeployment,
  type CreateScheduleInput,
  type UpdateScheduleInput,
  type Mount,
  type MountServiceType,
  type CreateMountInput,
  type MountPatch,
} from "@/lib/dokploy";
// Backups: S3 destinations + scheduled database backups (see the "backups"
// section below). Kept as a separate import to reduce merge churn.
import {
  listDestinations,
  createDestination,
  testDestination,
  removeDestination,
  listDatabaseBackups,
  createDatabaseBackup,
  updateDatabaseBackup,
  removeDatabaseBackup,
  runDatabaseBackup,
  listBackupFiles,
  restoreBackup,
  type BackupEngine,
  type S3Destination,
  type DatabaseBackup,
  type BackupFile,
  type CreateDestinationInput,
  type CreateBackupInput,
  type UpdateBackupInput,
  type RestoreBackupInput,
} from "@/lib/dokploy";
import { ENGINES, ENGINE_META, POSTGRES_KEEPS_ITS_VERSION } from "@/lib/engines";
import { randomPassword, randomServiceName } from "@/lib/names";
import { sessionExpiredResult } from "@/lib/session-action-error";
import { autoDetectAppBuilder, saveChosenAppBuilder } from "@/lib/builder-auto";
import { resolveDefaultGitBranch } from "@/lib/dockerfile-detection";
import {
  getProjectSettings,
  updateProjectSettings,
  updateProjectEnvironment,
  deleteProjectEnvironment,
  deleteProjectSettings,
} from "@/lib/project-settings-server";
import type { ProjectSettings } from "@/lib/project-settings";
import { domainTlsOptions } from "@/lib/domain-https";
import { readServiceVolumes } from "@/lib/volume-usage.server";
import type { VolumeUsage } from "@/lib/volume-usage";
import { duplicateService } from "@/lib/service-duplicate-operation";
import type { DuplicateServiceRef } from "@/lib/service-duplicate";
import { parseEnvironment, validateCron, validatePort, validateReplicas } from "@/lib/validation";
import { keepOutsideChanges } from "@/lib/variable-merge";
import { updateResourceSettings } from "@/lib/resource-settings";
import type { ResourceInputs } from "@/lib/resource-limits";
import {
  isCanvasNodeRole,
  normalizeServiceNotes,
  parseServiceDescription,
  serializeServiceDescription,
  type CanvasNodeRole,
} from "@/lib/service-notes";
import { validateComposeFile } from "@/lib/compose-validation";
import { CURATED_TEMPLATES } from "@/lib/switchyard-templates";
import { renderCuratedTemplateEnv } from "@/lib/templates/env.server";
import { parseAppPort } from "@/lib/app-port";
import { validateMount } from "@/lib/mounts";
import { preserveUrlCredentials } from "@/lib/url-credentials";
import { redactErrorMessage } from "@/lib/error-redaction";
import { ReferenceVariableError } from "@/lib/reference-environment";
import { PendingChangesError } from "@/lib/pending-changes";
import { validateRedirect, validateBasicAuth } from "@/lib/app-security";
import { rollbackApplication } from "@/lib/rollback-server";

type ActionFailure = { ok: false; error: string; code?: "unauthenticated" };
export type ActionResult = { ok: true } | ActionFailure;
export type QuickDeployResult = { ok: true; id: string } | ActionFailure;
/** Result of the "Generate URL" action: the freshly-attached host on success. */
export type GenerateUrlResult = { ok: true; host: string } | ActionFailure;

function fail(e: unknown): ActionFailure {
  // Keep the editor mounted for auth failures while preserving other redirects.
  const expired = sessionExpiredResult(e);
  if (expired) return expired;
  unstable_rethrow(e);
  return { ok: false, error: e instanceof Error ? e.message : String(e) };
}

/** Run a mutation, revalidate the page, normalize errors into the result. */
async function wrap(fn: () => Promise<unknown>): Promise<ActionResult> {
  try {
    await fn();
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

/** Backend errors for secret-bearing settings must not echo submitted values. */
async function wrapSensitive(
  fn: () => Promise<unknown>,
  error: string,
  secrets: readonly (string | null | undefined)[] | null = [],
): Promise<ActionResult> {
  try {
    await fn();
    return { ok: true };
  } catch (e) {
    const expired = sessionExpiredResult(e);
    if (expired) return expired;
    unstable_rethrow(e);
    return { ok: false, error: e instanceof ReferenceVariableError || e instanceof PendingChangesError ? e.message
      : secrets === null ? error : redactErrorMessage(e, error, secrets) };
  }
}

/** Like `wrap`, but returns the created id so the UI can open its drawer. */
async function wrapId(fn: () => Promise<string>): Promise<QuickDeployResult> {
  try {
    const id = await fn();
    return { ok: true, id };
  } catch (e) {
    return fail(e);
  }
}

export async function duplicateServiceAction(
  ref: DuplicateServiceRef,
  name: string,
  environmentId: string
): Promise<QuickDeployResult> {
  return wrapId(() => duplicateService(async (path, init) => {
    try {
      return await request(path, init);
    } catch (error) {
      unstable_rethrow(error);
      // Copies include secrets fetched only on the server. Backend errors may
      // echo any of them, so expose only our own validation/cleanup messages.
      if (error instanceof ReferenceVariableError) throw error;
      throw new Error("Could not duplicate the service. Please try again.");
    }
  }, ref, name, environmentId, randomUUID()));
}

/** Like `wrap`, but returns the generated host so the UI can surface it. */
async function wrapHost(fn: () => Promise<string>): Promise<GenerateUrlResult> {
  try {
    const host = await fn();
    return { ok: true, host };
  } catch (e) {
    return fail(e);
  }
}

/** Validate selections against the signed-in caller's current project tree. */
async function resolveTargetEnv(environmentId?: string): Promise<string> {
  if (environmentId !== undefined && (typeof environmentId !== "string" || !environmentId.trim())) {
    throw new Error("Invalid environment.");
  }
  let envs = (await listProjects()).flatMap((p) => p.environments);
  if (!envs.length && environmentId === undefined) {
    // Dokploy creates the first project's default environment automatically.
    await createProject("My Project");
    envs = (await listProjects()).flatMap((p) => p.environments);
    if (envs.length !== 1) throw new Error("Refresh the workspace and choose an environment.");
  }
  const selected = environmentId ?? (envs.length === 1 ? envs[0].environmentId : undefined);
  if (!selected?.trim() || envs.filter((e) => e.environmentId === selected).length !== 1) {
    throw new Error("Environment unavailable. Refresh the workspace and choose an environment.");
  }
  return selected;
}

async function requireWorkspaceEditor() {
  const member = await request<{ role?: unknown }>("user.get");
  if (!canEditWorkspace(member?.role)) throw new Error("Access denied.");
}

/** Merge just the edited field with the owned service's latest description. */
async function saveServiceDescription(id: string, change: { notes: string } | { role: CanvasNodeRole | null }): Promise<ActionResult> {
  try {
    if (typeof id !== "string" || !id.trim()) throw new Error("Invalid service.");
    if ("notes" in change ? typeof change.notes !== "string" : change.role !== null && !isCanvasNodeRole(change.role)) {
      throw new Error("Invalid service description.");
    }
    // A role change and a notes save share one Dokploy description. Read
    // inside the lock so neither can restore the other's previous value.
    await exclusive(`description:${id}`, async () => {
      await requireWorkspaceEditor();
      const { services } = await loadWorkspace({ includeRuntime: false, serviceIds: [id] });
      const matches = services.filter((candidate) => candidate.id === id);
      if (matches.length !== 1) throw new Error("Service unavailable.");
      const service = matches[0];
      const description = parseServiceDescription(service.description);
      if ("notes" in change) description.notes = normalizeServiceNotes(change.notes);
      else description.role = change.role;
      await updateServiceNotes(service, serializeServiceDescription(description));
    });
    return { ok: true };
  } catch (e) {
    const expired = sessionExpiredResult(e);
    if (expired) return expired;
    unstable_rethrow(e);
    return { ok: false, error: `Could not save service ${"notes" in change ? "notes" : "role"}. Please try again.` };
  }
}

export async function saveServiceNotesAction(id: string, notes: string): Promise<ActionResult> {
  return saveServiceDescription(id, { notes });
}

export async function saveServiceRoleAction(id: string, role: CanvasNodeRole | null): Promise<ActionResult> {
  return saveServiceDescription(id, { role });
}

// --- databases ----------------------------------------------------------------

/**
 * One-click: provision a database with a random name + password and the latest
 * version, then deploy it.
 */
export async function quickDeployDatabaseAction(
  engine: Engine,
  environmentId?: string
): Promise<QuickDeployResult> {
  return wrapId(async () => {
    const meta = ENGINE_META[engine];
    const id = await createDatabase({
      engine,
      name: randomServiceName(engine),
      environmentId: await resolveTargetEnv(environmentId),
      databasePassword: randomPassword(),
      dockerImage: `${meta.image}:${meta.versions[0]}`,
    });
    await databaseAction(engine, id, "deploy");
    return id;
  });
}

export async function lifecycleAction(
  engine: Engine,
  id: string,
  action: Action
): Promise<ActionResult> {
  return wrap(async () => {
    if (action === "remove") await requireServiceOwnership(engine, id);
    await databaseAction(engine, id, action);
  });
}

/** Both steps in one request: if the page is closed in between, the service must not stay stopped. */
export async function restartServiceAction(type: MountServiceType, id: string): Promise<ActionResult> {
  return wrap(async () => {
    await requireServiceOwnership(type, id);
    for (const action of ["stop", "start"] as const) {
      if (type === "application") await applicationAction(id, action);
      else if (type === "compose") await composeAction(id, action);
      else await databaseAction(type, id, action);
    }
  });
}

/** Patch a database's settings. A new image, limit or port is deployed at once. */
export async function updateDatabaseAction(
  engine: Engine,
  id: string,
  patch: DatabasePatch
): Promise<ActionResult> {
  const secrets = [patch.dockerImage];
  return wrapSensitive(async () => {
    const { externalPort, ...settings } = patch;
    if (typeof settings.dockerImage === "string") {
      const before = await getDatabaseImage(engine, id);
      const dockerImage = preserveUrlCredentials(settings.dockerImage, before.dockerImage);
      if (engine === "postgres" && dockerImage !== before.dockerImage) throw new ReferenceVariableError(POSTGRES_KEEPS_ITS_VERSION);
      secrets.push(dockerImage);
      await updateDatabase(engine, id, { ...settings, dockerImage });
      await deployDatabaseImage(engine, id, dockerImage, before);
    } else {
      await requireServiceOwnership(engine, id);
      await updateDatabase(engine, id, settings);
      // Not "reload": that only restarts the old containers with the old limits.
      if (settings.cpuLimit !== undefined || settings.memoryLimit !== undefined) await databaseAction(engine, id, "deploy");
    }
    // Dokploy deploys a new external port itself.
    if (externalPort !== undefined) await updateDatabase(engine, id, { externalPort });
  }, "Could not save database settings.", secrets);
}

type SavedEnvironment = { ok: true; env: string } | ActionFailure;

/** `loaded` is the text that the editor started with: what changed elsewhere since then stays. */
async function saveVariables(env: string, fallback: string, save: () => Promise<string>): Promise<SavedEnvironment> {
  const { error } = parseEnvironment(env);
  if (error) return { ok: false, error };
  let savedEnv = env;
  const result = await wrapSensitive(async () => {
    savedEnv = await save();
  }, fallback, null);
  return result.ok ? { ok: true, env: aiEditorSource(savedEnv) } : result;
}

export async function saveEnvironmentAction(engine: Engine, id: string, env: string, loaded?: string): Promise<SavedEnvironment> {
  if (!ENGINES.includes(engine)) return { ok: false, error: "Invalid database engine." };
  return saveVariables(env, "Could not save environment variables.", async () => {
    if (loaded === undefined) await requireServiceOwnership(engine, id);
    const next = loaded === undefined ? env : keepOutsideChanges(loaded, await getServiceEnvironment(engine, id), env);
    await saveEnvironment(engine, id, next);
    return next;
  });
}

/** Persist resource settings without deploying or reloading a container. */
export async function updateResourcesAction(
  kind: "application" | Engine,
  id: string,
  input: ResourceInputs
): Promise<ActionResult> {
  return wrapSensitive(
    () => updateResourceSettings(kind, id, input),
    "Could not save resource settings.",
  );
}

/** Environment values are fetched only by the open Variables tab. */
export async function loadServiceEnvAction(
  type: MountServiceType,
  id: string
): Promise<{ ok: true; env: string } | { ok: false; error: string }> {
  try {
    return { ok: true, env: aiEditorSource(await getServiceEnvironment(type, id)) };
  } catch (e) {
    const expired = sessionExpiredResult(e);
    if (expired) return expired;
    unstable_rethrow(e);
    return { ok: false, error: e instanceof ReferenceVariableError ? e.message : "Could not load environment variables." };
  }
}

export async function loadServiceWebhookAction(
  id: string
): Promise<{ ok: true; webhookUrl: string | null } | { ok: false; error: string }> {
  try {
    return { ok: true, webhookUrl: await getServiceWebhook(id) };
  } catch (e) {
    const expired = sessionExpiredResult(e);
    if (expired) return expired;
    unstable_rethrow(e);
    return { ok: false, error: "Could not load webhook URL." };
  }
}

export async function loadComposeFileAction(
  id: string
): Promise<{ ok: true; composeFile: string } | { ok: false; error: string }> {
  try {
    return { ok: true, composeFile: await getServiceComposeFile(id) };
  } catch (e) {
    const expired = sessionExpiredResult(e);
    if (expired) return expired;
    unstable_rethrow(e);
    return { ok: false, error: "Could not load compose file." };
  }
}

export async function loadServiceCommandsAction(
  type: MountServiceType,
  id: string
): Promise<{ ok: true; command: string | null; healthCheckSwarm: HealthCheckSwarm | null } | { ok: false; error: string }> {
  try {
    return { ok: true, ...await getServiceCommands(type, id) };
  } catch (e) {
    const expired = sessionExpiredResult(e);
    if (expired) return expired;
    unstable_rethrow(e);
    return { ok: false, error: "Could not load service commands." };
  }
}

// --- projects & environments ------------------------------------------------

export async function createProjectAction(name: string): Promise<ActionResult> {
  return wrap(() => createProject(name));
}
export async function getProjectSettingsAction(id: string): Promise<{ ok: true; project: ProjectSettings } | { ok: false; error: string }> {
  try {
    return { ok: true, project: await getProjectSettings(id) };
  } catch (e) {
    unstable_rethrow(e);
    return { ok: false, error: redactErrorMessage(e, "Could not load project settings.") };
  }
}
export async function updateProjectAction(id: string, name: string, description: string): Promise<ActionResult> {
  return wrapSensitive(() => updateProjectSettings(id, name, description), "Could not update project settings.");
}
export async function removeProjectAction(
  id: string,
  typedName: string,
  selectedProjectId: string | null,
  acknowledged: boolean,
  reviewedInventory: string,
): Promise<ActionResult> {
  return wrapSensitive(() => deleteProjectSettings(id, typedName, selectedProjectId, acknowledged, reviewedInventory), "Could not delete project.");
}
export async function createEnvironmentAction(
  projectId: string,
  name: string
): Promise<ActionResult> {
  return wrap(() => createEnvironment(projectId, name));
}
export async function renameEnvironmentAction(id: string, name: string): Promise<ActionResult> {
  return wrapSensitive(() => updateProjectEnvironment(id, name), "Could not rename environment.");
}
/** Deletes its services too. `reviewed` holds the ids of those that the page showed. */
export async function removeEnvironmentAction(id: string, reviewed: string[]): Promise<ActionResult> {
  return wrap(() => deleteProjectEnvironment(id, reviewed));
}

// --- applications -----------------------------------------------------------

/** One-click: create an application from a Docker image and deploy it. */
export async function quickDeployImageAction(
  image: string,
  name?: string,
  environmentId?: string,
  port?: string
): Promise<QuickDeployResult> {
  return wrapId(async () => {
    const trimmed = image.trim();
    if (!trimmed) throw new Error("Image is required.");
    const explicitPort = parseAppPort(port);
    // Derive a friendly name from the image (e.g. "nginx:alpine" -> "nginx").
    const derived = trimmed.split("/").pop()!.split(":")[0];
    const id = await createApplication(
      name?.trim() || randomServiceName(derived),
      await resolveTargetEnv(environmentId)
    );
    await setAppDockerSource(id, trimmed);
    const guess = await mintAutoDomain(id, explicitPort);
    await applicationAction(id, "deploy");
    // If this fails, the app's page still offers to change the port.
    if (explicitPort === undefined && guess) after(() => correctImagePort(id, guess).catch(() => {}));
    return id;
  });
}

/** Deploy a public Git repository, preferring a Dockerfile at its build root. */
export async function quickDeployRepoAction(
  repoUrl: string,
  branch?: string,
  environmentId?: string,
  buildPath = "/"
): Promise<QuickDeployResult> {
  return wrapId(async () => {
    const url = repoUrl.trim();
    if (!url) throw new Error("Repository URL is required.");
    // Derive a name from the repo (".../my-app.git" -> "my-app").
    const derived = url.replace(/\.git$/, "").split("/").filter(Boolean).pop() || "app";
    const id = await createApplication(
      randomServiceName(derived),
      await resolveTargetEnv(environmentId)
    );
    let selectedBranch = branch?.trim();
    let detectionOptions: { deadline: number; defaultBranchError?: string } | undefined;
    if (!selectedBranch) {
      // Resolve only after the authenticated app creation. Share the repository
      // probe budget with Dockerfile detection rather than waiting twice.
      const deadline = Date.now() + 8000;
      const resolved = await resolveDefaultGitBranch(url, undefined, deadline);
      selectedBranch = resolved.status === "resolved" ? resolved.branch : "main";
      detectionOptions = { deadline, ...(resolved.status === "failed" ? { defaultBranchError: resolved.reason } : {}) };
    }
    await setAppGitSource(id, url, selectedBranch, buildPath);
    const dockerfilePort = detectionOptions
      ? await autoDetectAppBuilder(id, true, detectionOptions)
      : await autoDetectAppBuilder(id, true);
    await mintAutoDomain(id, undefined, dockerfilePort);
    await applicationAction(id, "deploy");
    return id;
  });
}

/**
 * Best-effort: prepare a new app's public URL before deploying (no-op off the
 * Linux/Traefik path — see `ensureAutoDomain`). Never fails the deploy over
 * domain creation; the user can always add one in the Domains tab. Returns the
 * URL's port.
 */
async function mintAutoDomain(applicationId: string, port?: number, dockerfilePort?: number): Promise<number | null | undefined> {
  try {
    return (await ensureAutoDomain(applicationId, port, dockerfilePort))?.port;
  } catch {
    /* leave the app domain-less rather than failing the deploy */
  }
}

// --- github app (private repos) ---------------------------------------------

export type ListResult<T> = { ok: true; data: T } | { ok: false; error: string };

function listOk<T>(data: T): ListResult<T> {
  return { ok: true, data };
}

/** Configured GitHub App connections + the Dokploy URL to add a new one. */
export async function githubConnectionsAction(): Promise<
  ListResult<{ providers: GithubProvider[]; connectUrl: string }>
> {
  try {
    const providers = await listGithubProviders();
    return listOk({ providers, connectUrl: githubConnectUrl() });
  } catch (e) {
    return fail(e);
  }
}

export async function githubRepositoriesAction(
  githubId: string
): Promise<ListResult<GithubRepository[]>> {
  try {
    return listOk(await listGithubRepositories(githubId));
  } catch (e) {
    return fail(e);
  }
}

export async function githubBranchesAction(
  githubId: string,
  owner: string,
  repo: string
): Promise<ListResult<GithubBranch[]>> {
  try {
    return listOk(await listGithubBranches(githubId, owner, repo));
  } catch (e) {
    return fail(e);
  }
}

/**
 * One-click: create an application pointed at a private repo through a GitHub
 * App installation, then deploy it. A push to `branch` auto-deploys thereafter.
 */
export async function quickDeployGithubAction(input: {
  githubId: string;
  owner: string;
  repository: string;
  branch: string;
  environmentId?: string;
  buildPath?: string;
}): Promise<QuickDeployResult> {
  return wrapId(async () => {
    const { githubId, owner, repository, branch } = input;
    if (!githubId || !owner || !repository || !branch)
      throw new Error("Installation, repository and branch are required.");
    const id = await createApplication(
      randomServiceName(repository),
      await resolveTargetEnv(input.environmentId)
    );
    await setAppGithubSource(id, { githubId, owner, repository, branch, buildPath: input.buildPath });
    const dockerfilePort = await autoDetectAppBuilder(id, true);
    await mintAutoDomain(id, undefined, dockerfilePort);
    await applicationAction(id, "deploy");
    return id;
  });
}

export async function appLifecycleAction(id: string, action: Action): Promise<ActionResult> {
  return wrap(async () => {
    if (action === "remove") await requireServiceOwnership("application", id);
    if (action === "deploy") {
      await requireServiceOwnership("application", id);
      await autoDetectAppBuilder(id);
    }
    await applicationAction(id, action);
  });
}

export async function updateApplicationAction(
  id: string,
  patch: ApplicationPatch,
  redeploy = false
): Promise<ActionResult> {
  const invalid = patch.replicas == null ? null : validateReplicas(patch.replicas);
  if (invalid) return { ok: false, error: invalid };
  // Free-text errors can echo fragments of an inline secret, so these edits
  // retain the generic fallback. Scalar settings keep their validation errors.
  const hasFreeText = Boolean(patch.command || patch.healthCheckSwarm?.Test?.length || patch.description);
  return wrapSensitive(async () => {
    await requireServiceOwnership("application", id);
    await updateApplication(id, patch);
    if (redeploy) await applicationAction(id, "deploy");
  }, "Could not save application settings.", hasFreeText ? null : []);
}

export async function saveApplicationEnvAction(id: string, env: string, loaded?: string): Promise<SavedEnvironment> {
  return saveVariables(env, "Could not save application variables.", () => saveApplicationEnvironment(id, env, {}, loaded));
}

/** Set an application's build strategy (Nixpacks / Dockerfile / Railpack / …). */
export async function saveAppBuildTypeAction(
  id: string,
  patch: BuildTypePatch,
  redeploy = false
): Promise<ActionResult> {
  return wrap(async () => {
    await saveChosenAppBuilder(id, patch);
    if (redeploy) await applicationAction(id, "deploy");
  });
}

/**
 * Point a docker-image application at an image, optionally with private
 * registry credentials. Empty credentials preserve stored values; clearing
 * credentials requires the explicit clearCredentials flag.
 */
export async function setAppDockerSourceAction(
  id: string,
  dockerImage: string,
  registry?: DockerRegistryPatch,
  redeploy = false
): Promise<ActionResult> {
  const secrets: (string | null | undefined)[] = [registry?.username, registry?.password, registry?.registryUrl];
  return wrapSensitive(async () => {
    const image = dockerImage.trim();
    if (!image) throw new Error("Image is required.");
    secrets.push(dockerImage, image);
    const stored = await getApplicationSource(id);
    secrets.push(stored.dockerImage, stored.registryUrl, stored.username, stored.password);
    const hasCreds = registry && (
      registry.clearCredentials || registry.username || registry.password || registry.registryUrl != null
    );
    await setAppDockerSource(
      id,
      preserveUrlCredentials(image, stored.dockerImage),
      hasCreds ? {
        ...registry,
        registryUrl: registry.registryUrl == null
          ? registry.registryUrl
          : preserveUrlCredentials(registry.registryUrl, stored.registryUrl),
      } : undefined,
      stored
    );
    if (redeploy) await applicationAction(id, "deploy");
  }, "Could not save Docker source.", secrets);
}

export async function createDomainAction(
  applicationId: string,
  input: DomainInput
): Promise<ActionResult> {
  const error = validatePort(input?.port, "Container port");
  if (error) return { ok: false, error };
  return wrap(() => createDomain(applicationId, {
    ...input,
    host: input.host.trim(),
    https: input.https === true,
    certificateType: input.https === true ? input.certificateType : "none",
  }));
}

export async function domainHttpsConfiguredAction(): Promise<boolean | null> {
  try {
    return await domainHttpsConfigured();
  } catch (e) {
    unstable_rethrow(e);
    return null;
  }
}

export async function updateDomainAction(
  domainId: string,
  input: DomainInput
): Promise<ActionResult> {
  const error = validatePort(input?.port, "Container port");
  if (error) return { ok: false, error };
  return wrap(() => updateDomain(domainId, { ...input, host: input.host.trim() }));
}

export async function deleteDomainAction(domainId: string, applicationId?: string): Promise<ActionResult> {
  return wrap(() => deleteDomain(domainId, applicationId));
}

/**
 * Generate + attach a random public URL to an application with zero typing.
 * The host follows the install's auto-URL conventions (`.localhost` on Docker
 * Desktop, `*.traefik.me`/sslip.io on Linux); it is attached on the form's
 * currently-selected `port`. Returns the new host so the UI can highlight it.
 */
export async function generateDomainAction(
  applicationId: string,
  serviceName: string,
  port: number
): Promise<GenerateUrlResult> {
  const error = validatePort(port, "Container port");
  if (error) return { ok: false, error };
  return wrapHost(async () => {
    const g = await generateHostFor(serviceName);
    await createDomain(applicationId, {
      host: g.host,
      port,
      https: g.https,
      certificateType: g.certificateType,
      path: "/",
    });
    return g.host;
  });
}

/** Attach a domain to a compose service. `serviceName` is the compose service to route to. */
export async function createComposeDomainAction(
  composeId: string,
  serviceName: string,
  host: string,
  port: number,
  https: boolean
): Promise<ActionResult> {
  const error = validatePort(port);
  if (error) return { ok: false, error };
  return wrap(() => createComposeDomain(composeId, serviceName.trim(), host.trim(), port, domainTlsOptions(https)));
}

/**
 * Compose analog of `generateDomainAction`: mint a random host and route it to
 * one service in the stack. `serviceName` is the compose service to target;
 * `labelName` (usually that same service name) seeds the host prefix.
 */
export async function generateComposeDomainAction(
  composeId: string,
  serviceName: string,
  labelName: string,
  port: number
): Promise<GenerateUrlResult> {
  const error = validatePort(port);
  if (error) return { ok: false, error };
  return wrapHost(async () => {
    const g = await generateHostFor(labelName || serviceName);
    await createComposeDomain(composeId, serviceName.trim(), g.host, port, {
      https: g.https,
      certificateType: g.certificateType,
    });
    return g.host;
  });
}

// HTTP settings (apply at once) — Dokploy v0.30.10 shapes.

export async function createRedirectAction(
  applicationId: string,
  regex: string,
  replacement: string,
  permanent: boolean
): Promise<ActionResult> {
  const error = validateRedirect(regex, replacement, permanent);
  if (error) return { ok: false, error };
  return wrap(async () => {
    await assertApplicationAccess(applicationId);
    await createRedirect(applicationId, {
      regex: regex.trim(),
      replacement: replacement.trim(),
      permanent,
    });
  });
}

export async function updateRedirectAction(
  applicationId: string,
  redirectId: string,
  regex: string,
  replacement: string,
  permanent: boolean
): Promise<ActionResult> {
  const error = validateRedirect(regex, replacement, permanent);
  if (error) return { ok: false, error };
  return wrap(async () => {
    await assertApplicationAccess(applicationId, { kind: "redirects", id: redirectId });
    await updateRedirect(redirectId, { regex: regex.trim(), replacement: replacement.trim(), permanent });
  });
}

export async function deleteRedirectAction(applicationId: string, redirectId: string): Promise<ActionResult> {
  return wrap(async () => {
    await assertApplicationAccess(applicationId, { kind: "redirects", id: redirectId });
    await deleteRedirect(redirectId);
  });
}

export async function createPortAction(
  applicationId: string,
  publishedPort: number,
  targetPort: number,
  protocol: "tcp" | "udp",
  publishMode: "host" | "ingress"
): Promise<ActionResult> {
  const error = validatePort(publishedPort, "Published port") || validatePort(targetPort, "Target port");
  if (error) return { ok: false, error };
  return wrap(() => createPort(applicationId, { publishedPort, targetPort, protocol, publishMode }));
}

export async function deletePortAction(portId: string, applicationId: string): Promise<ActionResult> {
  return wrap(() => deletePort(portId, applicationId));
}

export async function createSecurityAction(
  applicationId: string,
  username: string,
  password: string
): Promise<ActionResult> {
  const error = validateBasicAuth(username, password);
  if (error) return { ok: false, error };
  return wrapSecurity(async () => {
    await assertApplicationAccess(applicationId);
    await createSecurity(applicationId, { username: username.trim(), password });
  }, "Could not save basic-auth user.");
}

export async function updateSecurityAction(
  applicationId: string,
  securityId: string,
  username: string,
  password: string
): Promise<ActionResult> {
  const error = validateBasicAuth(username, password);
  if (error) return { ok: false, error };
  return wrapSecurity(async () => {
    await assertApplicationAccess(applicationId, { kind: "security", id: securityId });
    await updateSecurity(securityId, { username: username.trim(), password });
  }, "Could not save basic-auth user.");
}

export async function deleteSecurityAction(applicationId: string, securityId: string): Promise<ActionResult> {
  return wrapSecurity(async () => {
    await assertApplicationAccess(applicationId, { kind: "security", id: securityId });
    await deleteSecurity(securityId);
  }, "Could not remove basic-auth user.");
}

/** Dokploy responses/errors can contain stored passwords; never echo them. */
async function wrapSecurity(fn: () => Promise<unknown>, error: string): Promise<ActionResult> {
  try {
    await fn();
    return { ok: true };
  } catch (e) {
    const expired = sessionExpiredResult(e);
    if (expired) return expired;
    unstable_rethrow(e);
    return { ok: false, error };
  }
}

// --- push-to-deploy + rollback ----------------------------------------------
// (Deploys-tab actions. Kept in their own section so the application actions
//  above stay untouched.)

/** Change only the branch, preserving stored source credentials and deploy triggers. */
export async function updateAppGitBranchAction(
  applicationId: string,
  branch: string
): Promise<ActionResult> {
  return wrapSensitive(
    async () => {
      await updateAppGitBranch(applicationId, branch);
      await autoDetectAppBuilder(applicationId);
    },
    "Could not save Git branch.",
    null,
  );
}

/**
 * Update a custom-git app's push-to-deploy config: branch, watch paths, and the
 * auto-deploy toggle that gates Dokploy's deploy webhook. `gitUrl`/`buildPath`
 * are re-sent because Dokploy's `saveGitProvider` replaces the whole git config;
 * the client passes the app's current values back. When `gitUrl` is absent the
 * git config is left untouched and only auto-deploy is changed.
 */
export async function updateGitDeployAction(
  applicationId: string,
  config: {
    gitUrl?: string | null;
    branch?: string;
    buildPath?: string;
    watchPaths?: string[];
    autoDeploy: boolean;
  }
): Promise<ActionResult> {
  const secrets = [config.gitUrl];
  return wrapSensitive(async () => {
    const stored = await getApplicationSource(applicationId);
    secrets.push(stored.gitUrl);
    if (config.gitUrl) {
      await setAppGitSource(
        applicationId,
        preserveUrlCredentials(config.gitUrl, stored.gitUrl),
        config.branch?.trim() || "main",
        config.buildPath?.trim() || "/",
        (config.watchPaths ?? []).map((p) => p.trim()).filter(Boolean)
      );
      await autoDetectAppBuilder(applicationId);
    }
    await setAppAutoDeploy(applicationId, config.autoDeploy);
  }, "Could not save Git deploy settings.", secrets);
}

/** The history shortcut follows the same application/snapshot checks as the drawer. */
export async function rollbackDeploymentAction(
  deploymentId: string, serviceId: string, currentDeploymentId?: string,
): Promise<ActionResult> {
  try {
    const tree = await request<Parameters<typeof rollbackApplication>[0]>("project.all");
    const member = await request<{ role?: string; organizationId?: string; activeOrganizationId?: string }>("user.get");
    if (!canEditWorkspace(member?.role) || !matchesActiveOrganization(member, tree)) {
      return { ok: false, error: "Access denied." };
    }
    const result = await rollbackApplication(tree, { serviceId, deploymentId, currentDeploymentId });
    return result.ok ? { ok: true } : { ok: false, error: result.error };
  } catch (error) {
    const expired = sessionExpiredResult(error);
    if (expired) return expired;
    unstable_rethrow(error);
    return { ok: false, error: "Could not confirm the rollback. Check access and deployment history before retrying." };
  }
}

// --- schedules --------------------------------------------------------------

export type SchedulesResult =
  | { ok: true; schedules: Schedule[] }
  | { ok: false; error: string };

/** Load an application's cron schedules (called on demand by the drawer tab). */
export async function listSchedulesAction(applicationId: string): Promise<SchedulesResult> {
  try {
    return { ok: true, schedules: await listSchedules(applicationId) };
  } catch (e) {
    return fail(e);
  }
}

export async function createScheduleAction(input: CreateScheduleInput): Promise<ActionResult> {
  const error = validateCron(input?.cronExpression);
  if (error) return { ok: false, error };
  return wrap(() => createSchedule({ ...input, cronExpression: input.cronExpression.trim() }));
}

export async function updateScheduleAction(
  scheduleId: string,
  input: UpdateScheduleInput
): Promise<ActionResult> {
  const error = validateCron(input?.cronExpression);
  if (error) return { ok: false, error };
  return wrap(() => updateSchedule(scheduleId, { ...input, cronExpression: input.cronExpression.trim() }));
}

export async function deleteScheduleAction(scheduleId: string): Promise<ActionResult> {
  return wrap(() => deleteSchedule(scheduleId));
}

export type ScheduleExecution = Pick<AppDeployment, "deploymentId" | "status" | "createdAt">;
export type ScheduleExecutionsResult =
  | { ok: true; executions: ScheduleExecution[] }
  | { ok: false; error: string };

export async function listScheduleExecutionsAction(scheduleId: string): Promise<ScheduleExecutionsResult> {
  try {
    const executions = await listScheduleExecutions(scheduleId);
    return {
      ok: true,
      executions: executions.map(({ deploymentId, status, createdAt }) => ({
        deploymentId, status, createdAt,
      })),
    };
  } catch (e) {
    unstable_rethrow(e);
    return fail(e);
  }
}

export type RunScheduleResult = { ok: true; message: string } | { ok: false; error: string };

function scheduleRunResult(status: string | undefined): RunScheduleResult {
  if (status === "error") {
    return {
      ok: false,
      error: "Schedule failed. Make sure the service is running and check the command and shell. See execution history below.",
    };
  }
  return {
    ok: true,
    message: status === "done" ? "Completed — see history below." : "Started — see history below.",
  };
}

export async function runScheduleAction(scheduleId: string): Promise<RunScheduleResult> {
  try {
    // Dokploy can return HTTP 200 with status "error"; surface it.
    const result = await runSchedule(scheduleId);
    return scheduleRunResult(result?.status);
  } catch (e) {
    unstable_rethrow(e);
    return fail(e);
  }
}

// --- compose ----------------------------------------------------------------

/** Create a blank compose stack (seeded with a starter file). */
export async function createComposeAction(
  name?: string,
  environmentId?: string
): Promise<QuickDeployResult> {
  return wrapId(async () =>
    createCompose(name?.trim() || randomServiceName("compose"), await resolveTargetEnv(environmentId))
  );
}

export async function composeLifecycleAction(id: string, action: Action): Promise<ActionResult> {
  return wrap(async () => {
    if (action === "remove") await requireServiceOwnership("compose", id);
    await composeAction(id, action);
  });
}

export async function saveComposeFileAction(
  id: string,
  composeFile: string,
  redeploy = false,
  loaded?: string
): Promise<ActionResult> {
  if (redeploy) {
    const error = validateComposeFile(composeFile, true);
    if (error) return { ok: false, error };
  }
  return wrapSensitive(async () => {
    if (loaded !== undefined && await getServiceComposeFile(id) !== loaded) {
      throw new ReferenceVariableError("Nothing was saved: this file was changed somewhere else after you opened it. Copy your changes, then reload the page.");
    }
    await updateComposeFile(id, composeFile);
    if (redeploy) await composeAction(id, "deploy");
  }, "Could not save compose file.", null);
}

export async function saveComposeEnvAction(id: string, env: string, loaded?: string): Promise<SavedEnvironment> {
  return saveVariables(env, "Could not save environment variables.", async () => {
    if (loaded === undefined) await requireServiceOwnership("compose", id);
    return saveComposeEnvironment(id, env, loaded);
  });
}

// --- backups ----------------------------------------------------------------
//
// Wraps Dokploy's S3 destinations + per-database scheduled backups. Mutations
// use the shared `wrap()`; the list/read actions return data, so they carry
// their own result shapes (mirroring `wrap`'s error normalization via `fail`).

export type DestinationsResult =
  | { ok: true; destinations: S3Destination[] }
  | { ok: false; error: string };
export type BackupsResult =
  | { ok: true; backups: DatabaseBackup[] }
  | { ok: false; error: string };
export type BackupFilesResult =
  | { ok: true; files: BackupFile[] }
  | { ok: false; error: string };

export async function listDestinationsAction(): Promise<DestinationsResult> {
  try {
    return { ok: true, destinations: await listDestinations() };
  } catch (e) {
    return fail(e);
  }
}

export async function testDestinationAction(
  input: CreateDestinationInput
): Promise<ActionResult> {
  // testConnection is a read-only probe; no revalidation needed but harmless.
  return wrap(() => testDestination(input));
}

export async function createDestinationAction(
  input: CreateDestinationInput
): Promise<ActionResult> {
  return wrap(() => createDestination(input));
}

export async function removeDestinationAction(destinationId: string): Promise<ActionResult> {
  return wrap(async () => {
    if (!(await listDestinations()).some((destination) => destination.destinationId === destinationId)) {
      throw new Error("Destination not found in this workspace.");
    }
    await removeDestination(destinationId);
  });
}

export async function listDatabaseBackupsAction(
  engine: BackupEngine,
  id: string
): Promise<BackupsResult> {
  try {
    return { ok: true, backups: await listDatabaseBackups(engine, id) };
  } catch (e) {
    return fail(e);
  }
}

export async function createDatabaseBackupAction(
  input: CreateBackupInput
): Promise<ActionResult> {
  return wrap(() => createDatabaseBackup(input));
}

export async function updateDatabaseBackupAction(
  input: UpdateBackupInput
): Promise<ActionResult> {
  return wrap(() => updateDatabaseBackup(input));
}

export async function removeDatabaseBackupAction(backupId: string): Promise<ActionResult> {
  return wrap(() => removeDatabaseBackup(backupId));
}

/** Trigger an immediate "back up now" run. */
export async function runDatabaseBackupAction(
  engine: BackupEngine,
  backupId: string
): Promise<ActionResult> {
  return wrap(() => runDatabaseBackup(engine, backupId));
}

export async function listBackupFilesAction(
  destinationId: string,
  search = ""
): Promise<BackupFilesResult> {
  try {
    return { ok: true, files: await listBackupFiles(destinationId, search) };
  } catch (e) {
    return fail(e);
  }
}

/** Restore a backup (destructive — the UI confirms before calling this). */
export async function restoreBackupAction(input: RestoreBackupInput): Promise<ActionResult> {
  return wrap(() => restoreBackup(input));
}

// --- templates (one-click catalog) ------------------------------------------

/** Clients select a known stack. Only the server supplies YAML and credentials. */
export async function quickDeployCuratedTemplateAction(
  templateId: string,
  environmentId?: string
): Promise<QuickDeployResult> {
  const template = CURATED_TEMPLATES.find((item) => item.id === templateId);
  if (!template) return { ok: false, error: "Unknown Switchyard template." };
  try {
    await requireWorkspaceEditor();
    const target = await resolveTargetEnv(environmentId);
    const env = renderCuratedTemplateEnv(template);
    const notes = template.setupChecklist.map((step, i) => `${i + 1}. ${step}`).join("\n");
    const id = await createCompose(template.name, target, template.composeFile, {
      description: normalizeServiceNotes(notes),
      // As in deployTemplate, let Dokploy attach routed services to Traefik.
      isolatedDeployment: false,
    });
    await saveComposeEnvironment(id, env);
    await composeAction(id, "deploy");
    return { ok: true, id };
  } catch (error) {
    const expired = sessionExpiredResult(error);
    if (expired) return expired;
    unstable_rethrow(error);
    // Even a failed deployment can echo the generated environment or part of it.
    return { ok: false, error: "Could not deploy the template. Check your environment and permissions, then refresh before retrying." };
  }
}

export type TemplateListResult =
  | { ok: true; templates: DokployTemplate[] }
  | { ok: false; error: string };

/** Fetch Dokploy's one-click template catalog for the New-service menu. */
export async function listTemplatesAction(): Promise<TemplateListResult> {
  try {
    return { ok: true, templates: await listTemplates() };
  } catch (e) {
    return fail(e);
  }
}

/**
 * One-click: provision a catalog template into an environment (Dokploy creates
 * the compose stack from the template) and deploy it, matching the other quick
 * deploys. Returns the new compose service id so the UI can open its drawer.
 */
export async function quickDeployTemplateAction(
  templateId: string,
  environmentId?: string
): Promise<QuickDeployResult> {
  return wrapId(async () => {
    const id = templateId.trim();
    if (!id) throw new Error("Template is required.");
    const composeId = await deployTemplate(id, await resolveTargetEnv(environmentId));
    await composeAction(composeId, "deploy");
    return composeId;
  });
}

// --- mounts (persistent volumes) --------------------------------------------

export type MountsResult = { ok: true; mounts: Mount[]; usage: VolumeUsage[]; usageAvailable: boolean } | { ok: false; error: string };

/** Read-only: the mounts attached to a service (fetched when the tab opens). */
export async function listMountsAction(
  serviceType: MountServiceType,
  serviceId: string
): Promise<MountsResult> {
  try {
    const { services } = await loadWorkspace();
    const service = services.find((s) => s.id === serviceId &&
      (s.kind === "database" ? s.engine : s.kind) === serviceType);
    if (!service) return { ok: false, error: "Unknown service." };
    return { ok: true, ...(await readServiceVolumes(service)) };
  } catch (e) {
    unstable_rethrow(e);
    return { ok: false, error: "Could not load mounts." };
  }
}

export async function createMountAction(input: CreateMountInput): Promise<ActionResult> {
  try {
    const mounts = await listMounts(input.serviceType, input.serviceId);
    // Dokploy writes filePath beneath its managed files directory. Never accept
    // a client-supplied source path, or reuse a filename belonging to another mount.
    const mount = {
      type: input.type,
      mountPath: input.mountPath,
      ...(input.type === "volume" ? { volumeName: input.volumeName } : {
        filePath: `${randomUUID()}.conf`,
        content: input.content,
      }),
    };
    const error = validateMount(mount, mounts);
    if (error) return { ok: false, error };
    await createMount({ serviceType: input.serviceType, serviceId: input.serviceId, ...mount });
    return { ok: true };
  } catch (e) {
    unstable_rethrow(e);
    return { ok: false, error: "Could not add mount." };
  }
}

export async function updateMountAction(
  serviceType: MountServiceType,
  serviceId: string,
  mountId: string,
  patch: MountPatch
): Promise<ActionResult> {
  try {
    const mounts = await listMounts(serviceType, serviceId);
    const existing = mounts.find((mount) => mount.mountId === mountId);
    if (!existing || existing.type === "bind" || (patch.type && patch.type !== existing.type)) {
      return { ok: false, error: "Could not update mount." };
    }
    const mount = {
      type: existing.type,
      mountPath: patch.mountPath ?? existing.mountPath,
      ...(existing.type === "volume" ? { volumeName: patch.volumeName ?? existing.volumeName ?? "" } : {
        filePath: existing.filePath ?? "",
        content: patch.content ?? existing.content ?? "",
      }),
    };
    const error = validateMount(mount, mounts, mountId);
    if (error) return { ok: false, error };
    await updateMount(mountId, mount);
    return { ok: true };
  } catch (e) {
    unstable_rethrow(e);
    return { ok: false, error: "Could not update mount." };
  }
}

export async function removeMountAction(
  serviceType: MountServiceType,
  serviceId: string,
  mountId: string
): Promise<ActionResult> {
  try {
    const mounts = await listMounts(serviceType, serviceId);
    const mount = mounts.find((mount) => mount.mountId === mountId);
    if (!mount || mount.type === "bind") return { ok: false, error: "Could not remove mount." };
    await removeMount(mountId);
    return { ok: true };
  } catch (e) {
    unstable_rethrow(e);
    return { ok: false, error: "Could not remove mount." };
  }
}
