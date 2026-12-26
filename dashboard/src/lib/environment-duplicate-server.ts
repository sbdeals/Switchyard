import "server-only";

import { createHash } from "node:crypto";
import { request } from "./dokploy";
import { recordPreview } from "./environment-preview-server";
import { linkedAppNames, readReferenceEnvironment } from "./reference-environment";
import { setVariable, variableValues } from "./shared-variables";
import {
  DuplicateValidationError,
  planEnvironmentDuplicate,
  previewOptions,
  summarizeEnvironmentDuplicate,
  type DuplicateOptions,
  type DuplicatePlan,
  type DuplicateServiceType,
  type RawDuplicateService,
} from "./environment-duplicate";

export type DuplicateEvent =
  | { type: "environment"; environmentId: string }
  | {
      type: "service";
      sourceId: string;
      status: "copying" | "copied" | "failed" | "deploying" | "deployed" | "deploy-failed" | "deploy-skipped";
      id?: string;
      error?: string;
    }
  | { type: "done"; failed: number; environmentId: string }
  | { type: "error"; error: string };

interface RawEnvironment {
  environmentId: string;
  name: string;
  env?: string | null;
  [key: string]: unknown;
}

interface RawProject {
  projectId: string;
  organizationId?: string;
  name: string;
  environments: RawEnvironment[];
}

const serviceCollections: [string, DuplicateServiceType][] = [
  ["applications", "application"], ["compose", "compose"],
  ["postgres", "postgres"], ["mysql", "mysql"], ["mariadb", "mariadb"],
  ["mongo", "mongo"], ["redis", "redis"],
];

/** Only project.all grants access. A wider environment.one response must never expand it. */
export function previewSelection(source: object, serviceIds: string[]) {
  const selected = new Set(serviceIds);
  const granted = new Map<string, DuplicateServiceType>();
  for (const [collection, type] of serviceCollections) {
    const entries = (source as Record<string, unknown>)[collection] ?? [];
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      const id = entry?.[`${type}Id`];
      if (!selected.has(id)) continue;
      if (granted.has(id)) return;
      granted.set(id, type);
    }
  }
  if (granted.size === selected.size) return granted;
}

/** Validate the request before using client-supplied IDs in API requests. */
export function duplicateOptions(input: unknown): DuplicateOptions {
  if (!input || typeof input !== "object") throw new DuplicateValidationError("Invalid duplicate options.");
  const value = input as Record<string, unknown>;
  if (typeof value.projectId !== "string" || !value.projectId ||
      typeof value.sourceEnvironmentId !== "string" || !value.sourceEnvironmentId ||
      typeof value.name !== "string" ||
      (value.copyVariables !== undefined && typeof value.copyVariables !== "boolean") ||
      (value.deploy !== undefined && typeof value.deploy !== "boolean")) {
    throw new DuplicateValidationError("Invalid duplicate options.");
  }
  const preview = previewOptions(value.preview);
  return {
    projectId: value.projectId,
    sourceEnvironmentId: value.sourceEnvironmentId,
    name: value.name,
    copyVariables: value.copyVariables as boolean | undefined,
    deploy: value.deploy as boolean | undefined,
    ...(preview ? { preview } : {}),
  };
}

/** Raw Dokploy error bodies can contain settings; never send them to the browser. */
export function duplicateError(error: unknown): string {
  return error instanceof DuplicateValidationError
    ? error.message
    : "Could not duplicate the environment. Check your session and Dokploy connection, then review the services left in the new environment.";
}

/** New service appNames differ; preserved display names keep references local. */
function duplicateVariableSource(stored: string, services: RawDuplicateService[]): string {
  const source = readReferenceEnvironment(stored);
  const local = variableValues(source);
  const appNames = linkedAppNames(stored);
  const named = (alias: string) => services.filter(({ detail }) => [detail.name, detail.appName]
    .some((name) => typeof name === "string" && name.toLowerCase() === alias));
  let rewritten = source;
  for (const [key, value] of Object.entries(local)) {
    const next = value.replace(/\$\{\{([^{}\r\n]*)\}\}/g, (token, expression: string) => {
      if (/^(project|environment|vault)\./.test(expression) || Object.hasOwn(local, expression)) return token;
      const separator = expression.lastIndexOf(".");
      if (separator < 1) return token;
      let alias = expression.slice(0, separator).trim().toLowerCase();
      // Renamed since the last save: the app name leads to the name it has now.
      if (!named(alias).length) alias = appNames.get(alias)?.toLowerCase() ?? alias;
      const targets = named(alias);
      if (targets.length !== 1 || typeof targets[0].detail.name !== "string") return token;
      const name = targets[0].detail.name;
      if (typeof targets[0].detail.appName !== "string" || targets[0].detail.appName.toLowerCase() !== alias) return token;
      if (/[{}\r\n]/.test(name)) {
        throw new DuplicateValidationError("Rename the referenced service to remove braces or line breaks before duplicating its environment.");
      }
      const reference = `${name}.${expression.slice(separator + 1).trim()}`;
      // A space avoids reserved shared scopes and local dotted-key collisions;
      // the cross-service resolver trims it after checking native references.
      return /^(project|environment|vault)\./.test(reference) || Object.hasOwn(local, reference)
        ? `\${{ ${reference} }}` : `\${{${reference}}}`;
    });
    if (next !== value) rewritten = setVariable(rewritten, key, next);
  }
  return rewritten;
}

function containsReferences(env: unknown): boolean {
  return typeof env === "string" && Object.values(variableValues(env)).some((value) => value.includes("${{"));
}

export async function prepareEnvironmentDuplicate(input: DuplicateOptions) {
  const options = duplicateOptions(input);
  // Every read uses the caller's Dokploy session, including the project scope check.
  const projects = await request<RawProject[]>("project.all");
  const project = projects.find((p) => p.projectId === options.projectId);
  const source = project?.environments.find((e) => e.environmentId === options.sourceEnvironmentId);
  if (!project || !source || (source.projectId !== undefined && source.projectId !== project.projectId)) {
    throw new DuplicateValidationError("Source environment was not found in this project.");
  }
  const selection = options.preview && previewSelection(source, options.preview.serviceIds);
  if (options.preview && !selection) {
    throw new DuplicateValidationError("One or more selected services are unavailable in this environment.");
  }
  const detail = await request<RawEnvironment>(`environment.one?environmentId=${encodeURIComponent(source.environmentId)}`);
  if (detail.environmentId !== source.environmentId || (detail.projectId !== undefined && detail.projectId !== project.projectId)) {
    throw new DuplicateValidationError("The source environment changed. Refresh and try again.");
  }
  if (!selection && Array.isArray(detail.libsql) && detail.libsql.length > 0) {
    throw new DuplicateValidationError("This environment contains libSQL services, which cannot be duplicated yet.");
  }
  const services: RawDuplicateService[] = [];
  for (const [collection, type] of serviceCollections) {
    const refs = (detail[collection] ?? source[collection] ?? []) as Record<string, unknown>[];
    for (const ref of refs) {
      const id = ref[`${type}Id`];
      if (typeof id !== "string" || !id) throw new DuplicateValidationError("A source service has no ID. Refresh the workspace and try again.");
      if (selection && selection.get(id) !== type) continue;
      const [service, mounts] = await Promise.all([
        request<Record<string, unknown>>(`${type}.one?${type}Id=${encodeURIComponent(id)}`),
        request<Record<string, unknown>[]>(`mounts.listByServiceId?serviceType=${type}&serviceId=${encodeURIComponent(id)}`),
      ]);
      if ((service[`${type}Id`] !== undefined && service[`${type}Id`] !== id) ||
          (service.projectId !== undefined && service.projectId !== project.projectId)) {
        throw new DuplicateValidationError("The source service changed. Refresh and try again.");
      }
      services.push({ type, id, detail: service, mounts });
    }
  }
  if (options.copyVariables !== false) {
    for (const service of services) {
      service.detail = {
        ...service.detail,
        env: duplicateVariableSource(typeof service.detail.env === "string" ? service.detail.env : "", services),
      };
    }
  }
  const plan = planEnvironmentDuplicate({
    ...project,
    environments: project.environments.map((e) => e.environmentId === source.environmentId
      ? { ...e, env: options.copyVariables !== false ? duplicateVariableSource(detail.env ?? "", services) : detail.env }
      : e),
  }, options, services);
  const fingerprint = createHash("sha256").update(JSON.stringify([project.organizationId, plan])).digest("hex");
  return {
    plan, summary: summarizeEnvironmentDuplicate(plan), fingerprint, organizationId: project.organizationId,
    existingEnvironments: new Set(project.environments.map((env) => env.environmentId)),
  };
}

const running = new Set<string>();

/** Re-read the reviewed plan before any mutation; partial copies are never removed. */
export async function executeEnvironmentDuplicate(
  input: DuplicateOptions,
  fingerprint: string,
  emit: (event: DuplicateEvent) => void,
  grant?: { organizationId?: string },
): Promise<void> {
  const options = duplicateOptions(input);
  const key = `${options.projectId}\0${options.name.trim().toLowerCase()}`;
  if (running.has(key)) throw new DuplicateValidationError("This environment is already being duplicated. Wait for it to finish and refresh.");
  running.add(key);
  try {
    const prepared = await prepareEnvironmentDuplicate(options);
    if (prepared.fingerprint !== fingerprint || (grant && grant.organizationId !== prepared.organizationId)) {
      throw new DuplicateValidationError("The source or options changed after preflight. Review a new preflight before duplicating.");
    }
    await copyPlan(prepared, emit);
  } finally {
    running.delete(key);
  }
}

async function copyPlan(
  { plan, organizationId, existingEnvironments }: Awaited<ReturnType<typeof prepareEnvironmentDuplicate>>,
  emit: (event: DuplicateEvent) => void,
) {
  const created = await request<{ environmentId: string; projectId?: string; isDefault?: boolean }>("environment.create", {
    method: "POST", body: { projectId: plan.options.projectId, name: plan.options.name },
  });
  const environmentId = created.environmentId;
  if (typeof environmentId !== "string" || !environmentId || existingEnvironments.has(environmentId) ||
      created.isDefault || (created.projectId !== undefined && created.projectId !== plan.options.projectId)) {
    throw new DuplicateValidationError("Dokploy did not return the new environment ID. Refresh the project before trying again.");
  }
  emit({ type: "environment", environmentId });
  const { projectId, preview } = plan.options;
  const createdAt = Date.now();
  const inventory: { kind: DuplicateServiceType; id: string }[] = [];
  let failed: number;
  try {
    failed = await copyServices(plan, environmentId, emit, inventory);
  } finally {
    // Record even a partial preview so the user can clean it up. Do not offer
    // teardown while copy operations are still writing to the target.
    if (preview) {
      try {
        await recordPreview({ projectId, organizationId, environmentId }, preview, inventory, createdAt);
      } catch {
        throw new DuplicateValidationError("The copy remains in Projects, but preview metadata could not be saved. Check dashboard storage and remove the environment manually when finished.");
      }
    }
  }
  if (preview) {
    const { emitProjectWebhook } = await import("./project-webhooks");
    await emitProjectWebhook(projectId, "preview.created", { environmentId }, organizationId);
  }
  emit({ type: "done", failed, environmentId });
}

async function copyServices(
  plan: DuplicatePlan, environmentId: string, emit: (event: DuplicateEvent) => void,
  inventory: { kind: DuplicateServiceType; id: string }[],
) {
  if (plan.environment) {
    try {
      await request("environment.update", { method: "POST", body: { ...plan.environment, environmentId } });
    } catch {
      throw new DuplicateValidationError("The new environment was created, but its shared variables could not be copied. The environment remains available to inspect; no services were created.");
    }
  }
  const copied: { sourceId: string; type: DuplicateServiceType; id: string }[] = [];
  const deferred: { sourceId: string; type: DuplicateServiceType; id: string; environment: Record<string, unknown> }[] = [];
  const volumes = new Map<string, string>();
  let failed = 0;
  for (const service of plan.services) {
    let id: string | undefined;
    let stage = "create service";
    emit({ type: "service", sourceId: service.sourceId, status: "copying" });
    try {
      const idKey = `${service.type}Id`;
      const result = await request<Record<string, unknown>>(`${service.type}.create`, {
        method: "POST", body: { ...service.create, environmentId },
      });
      const createdId = result[idKey];
      if (typeof createdId !== "string" || !createdId || createdId === service.sourceId ||
          (result.environmentId !== undefined && result.environmentId !== environmentId)) {
        throw new Error("Invalid created service identity");
      }
      id = createdId;
      inventory.push({ kind: service.type, id });
      stage = "copy service settings";
      await request(`${service.type}.update`, {
        method: "POST", body: { ...service.update, [idKey]: id },
      });
      const deferVariables = service.environment && containsReferences(service.environment.env);
      if (service.environment && !deferVariables) {
        stage = "copy variables";
        await request(`${service.type}.saveEnvironment`, {
          method: "POST", body: { ...service.environment, [idKey]: id },
        });
      }
      stage = "copy ports";
      for (const port of service.ports) {
        await request("port.create", { method: "POST", body: { ...port, applicationId: id } });
      }
      stage = "copy mount definitions";
      if (service.mounts.length > 0) {
        // Database creation adds a default data mount. Reuse it rather than
        // adding a second mount at the same container path.
        const defaults = await request<Record<string, unknown>[]>(`mounts.listByServiceId?serviceType=${service.type}&serviceId=${encodeURIComponent(id)}`);
        for (const [index, mount] of service.mounts.entries()) {
          const { sourceVolumeName, ...body } = mount;
          if (mount.type === "volume") {
            const key = JSON.stringify([service.create.serverId ?? null, sourceVolumeName ?? `${service.sourceId}:${index}`]);
            let name = volumes.get(key);
            if (!name) {
              name = `duplicate-${environmentId.replace(/[^a-zA-Z0-9-]/g, "-")}-${volumes.size}`;
              volumes.set(key, name);
            }
            body.volumeName = name;
          }
          const existing = defaults.find((m) => m.mountPath === mount.mountPath && typeof m.mountId === "string");
          await request(existing ? "mounts.update" : "mounts.create", {
            method: "POST",
            body: existing ? { ...body, mountId: existing.mountId } : { ...body, serviceType: service.type, serviceId: id },
          });
        }
      }
      if (deferVariables && service.environment) {
        deferred.push({ sourceId: service.sourceId, type: service.type, id, environment: service.environment });
      } else {
        copied.push({ sourceId: service.sourceId, type: service.type, id });
        emit({ type: "service", sourceId: service.sourceId, status: "copied", id });
      }
    } catch {
      failed++;
      emit({ type: "service", sourceId: service.sourceId, status: "failed", id,
        error: `Could not ${stage}.${id ? " The created service remains in the new environment." : " Check the new environment before retrying."}` });
    }
  }
  // Reference validation needs all destination database records to exist.
  // Keep ordinary env saves in their original order for non-reference copies.
  for (const service of deferred) {
    try {
      await request(`${service.type}.saveEnvironment`, {
        method: "POST", body: { ...service.environment, [`${service.type}Id`]: service.id },
      });
      copied.push({ sourceId: service.sourceId, type: service.type, id: service.id });
      emit({ type: "service", sourceId: service.sourceId, status: "copied", id: service.id });
    } catch {
      failed++;
      emit({ type: "service", sourceId: service.sourceId, status: "failed", id: service.id,
        error: "Could not copy variable references. The created service remains in the new environment; review its Variables before deploying." });
    }
  }
  if (plan.options.deploy) {
    const setupFailed = failed > 0;
    for (const service of copied) {
      if (setupFailed) {
        emit({ type: "service", sourceId: service.sourceId, status: "deploy-skipped", id: service.id,
          error: "Deployment skipped because one or more services could not be copied. Review the partial environment first." });
        continue;
      }
      emit({ type: "service", sourceId: service.sourceId, status: "deploying", id: service.id });
      try {
        await request(`${service.type}.deploy`, { method: "POST", body: { [`${service.type}Id`]: service.id } });
        emit({ type: "service", sourceId: service.sourceId, status: "deployed", id: service.id });
      } catch {
        failed++;
        emit({ type: "service", sourceId: service.sourceId, status: "deploy-failed", id: service.id,
          error: "Deployment could not be queued. The copied service remains available to inspect and deploy manually." });
      }
    }
  }
  return failed;
}
