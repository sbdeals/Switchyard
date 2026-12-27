import { randomBytes } from "node:crypto";
import { buildDatabaseReferenceVariables } from "../database-reference-variables.ts";
import { ENGINES } from "../engines.ts";
import { serializeServiceDescription, type CanvasNodeRole } from "../service-notes.ts";
import { healthCommand } from "./compose.ts";
import { environment, type CreatedResource } from "./environment.ts";
import { databaseCredentials, databaseFields } from "./graph.ts";
import { compileBlueprint } from "./planner.ts";
import { invalid, isRecord } from "./schema.ts";
import type { ApplyResult, BlueprintStep, PlannedResource, StepResult } from "./types.ts";

type Request = <T>(path: string, init?: { method?: "GET" | "POST"; body?: unknown }) => Promise<T>;
interface ApplyOptions {
  blueprint: unknown;
  environmentId: string;
  inputs?: unknown;
  autoDeploy?: boolean;
  scope?: { projectId: string; projects: { projectId: string; environments: { environmentId: string }[] }[] };
}
type Post = (path: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** Capture the caller's preflight tree before making any writes. A malformed
 * create reply must never authorize changes to a pre-existing service. */
function existingServices(scope: ApplyOptions["scope"], environmentId: string) {
  const ids = new Set<string>();
  if (!scope) return ids;
  let targets = 0;
  for (const project of scope.projects) {
    for (const env of project.environments) {
      if (env.environmentId === environmentId) {
        if (project.projectId !== scope.projectId ||
            ("projectId" in env && env.projectId !== undefined && env.projectId !== scope.projectId)) {
          invalid("environmentId", "Environment does not belong to this project.");
        }
        targets++;
      }
      const row: Record<string, unknown> = env;
      for (const kind of ["application", "compose", ...ENGINES]) {
        const services = row[kind === "application" ? "applications" : kind] ?? [];
        if (!Array.isArray(services)) invalid("environmentId", "Cannot verify existing services.");
        for (const service of services) {
          const id = isRecord(service) && service[kind + "Id"];
          if (typeof id !== "string" || !id) invalid("environmentId", "Cannot verify existing services.");
          ids.add(id);
        }
      }
    }
  }
  if (targets !== 1) invalid("environmentId", "Choose one existing environment.");
  return ids;
}

const canvasRole: Record<NonNullable<PlannedResource["role"]>, CanvasNodeRole> = {
  input: "input", ai: "ai", worker: "worker", automation: "worker",
  dashboard: "dashboard", api: "dashboard", web: "dashboard", media: "dashboard",
};

async function configure(r: PlannedResource, id: string, post: Post) {
  const { source, notes, healthCheck } = r;
  const settings: Record<string, unknown> = {};
  if (notes || r.role) {
    settings.description = serializeServiceDescription({ notes: notes ?? "", role: r.role ? canvasRole[r.role] : null });
  }
  if (source?.type === "compose") {
    settings.sourceType = "raw";
    settings.composeFile = source.yaml;
  } else if (source?.type === "docker") {
    await post("application.saveDockerProvider", {
      applicationId: id, dockerImage: source.image, username: null, password: null, registryUrl: null,
    });
  } else if (source?.type === "github") {
    await post("application.saveGitProvider", {
      applicationId: id, customGitUrl: source.repo.startsWith("https://") ? source.repo : `https://github.com/${source.repo}`,
      customGitBranch: source.branch ?? "main", customGitBuildPath: "/", watchPaths: [],
    });
  }
  if (healthCheck && r.kind !== "compose") {
    settings.healthCheckSwarm = {
      Test: healthCommand(healthCheck),
      Interval: healthCheck.intervalSeconds! * 1e9, Timeout: 5e9, StartPeriod: 60e9, Retries: 3,
    };
  }
  if (Object.keys(settings).length) await post(`${r.kind}.update`, { [`${r.kind}Id`]: id, ...settings });
}

/** Validate synchronously before a route opens a progress stream. */
export function prepareApply(options: ApplyOptions) {
  const { environmentId, autoDeploy = false, scope } = options;
  if (typeof environmentId !== "string" || !environmentId.trim()) invalid("environmentId", "Choose an environment.");
  if (typeof autoDeploy !== "boolean") invalid("autoDeploy", "Expected a boolean.");
  const existing = existingServices(scope, environmentId);
  const compiled = compileBlueprint(options.blueprint, options.inputs);
  const { plan, nodes, order } = compiled;
  if (!plan.readyToDeploy) invalid("inputs", `Missing required inputs: ${plan.missingInputs.join(", ")}.`);
  const steps = [...plan.steps];
  if (autoDeploy) {
    for (const id of order) steps.push({ action: "deploy", resourceId: id, label: `Deploy ${nodes.get(id)!.resource.name}` });
  }
  return async (request: Request, report?: (step: StepResult) => void): Promise<ApplyResult> => {
    const post: Post = (path, body) => request(path, { method: "POST", body });
    const created = new Map<string, CreatedResource>();
    // A database password is also a syntactically valid ID or hostname.
    // Reject reflected credentials before recording IDs or building aliases.
    const issued: string[] = [];
    const reflectsPassword = (value: string) => issued.some((password) => value.includes(password));
    const result: ApplyResult = { ok: true, steps: [], created: [], positions: {}, postDeployNotes: plan.postDeployNotes };

    async function create(r: PlannedResource) {
      const { resource } = nodes.get(r.id)!;
      const body: Record<string, unknown> = { name: r.name, environmentId };
      if ("kind" in resource) {
        body.dockerImage = r.dockerImage;
        for (const key of databaseCredentials(resource.kind)) {
          const password = randomBytes(32).toString("hex");
          issued.push(password);
          body[key] = password;
        }
        if (r.databaseUser) body.databaseUser = r.databaseUser;
        if (r.databaseName) body.databaseName = r.databaseName;
      }
      const key = `${r.kind}Id`;
      const record = await post(`${r.kind}.create`, body);
      const id = record?.[key];
      if (typeof id !== "string" || !/^[\w-]{1,256}$/.test(id) || Object.hasOwn(Object.prototype, id) ||
          reflectsPassword(id) || existing.has(id) || result.created.some((item) => item.id === id) ||
          (scope && record.projectId !== undefined && record.projectId !== scope.projectId) ||
          (record.environmentId !== undefined && record.environmentId !== environmentId)) throw new Error();
      result.created.push({ resourceId: r.id, id, kind: r.kind });
      let appName = record.appName;
      if (!appName && plan.connections.some((wire) => wire.from === r.id)) {
        const detail = await request<Record<string, unknown>>(`${r.kind}.one?${key}=${encodeURIComponent(id)}`);
        if ((detail[key] !== undefined && detail[key] !== id) ||
            (scope && detail.projectId !== undefined && detail.projectId !== scope.projectId) ||
            (detail.environmentId !== undefined && detail.environmentId !== environmentId)) throw new Error();
        appName = detail.appName;
        if (!appName) throw new Error();
      }
      const host = appName ?? id;
      // The alias becomes part of a managed variable reference. Shared and
      // vault prefixes must never take precedence over this new service.
      if (typeof host !== "string" || !/^[\w.-]{1,256}$/.test(host) || reflectsPassword(host) ||
          /^(project|environment|vault)(\.|$)/.test(host) ||
          [...created.values()].some((item) => item.appName.toLowerCase() === host.toLowerCase())) throw new Error();
      // Match the reference resolver's choice of MySQL/MariaDB credentials.
      const password = r.databaseUser === "root" && body.databaseRootPassword ? body.databaseRootPassword : body.databasePassword;
      const variables = "kind" in resource ? buildDatabaseReferenceVariables({
        engine: resource.kind, appName: host, ...databaseFields(resource),
      }, password as string) : {};
      created.set(r.id, { id, appName: host, variables });
    }

    async function perform(step: BlueprintStep) {
      if (step.action === "layout") {
        result.positions = Object.fromEntries(result.created.map(({ id, resourceId }) => [id, plan.positions[resourceId]!]));
        return;
      }
      const r = plan.resources.find(({ id }) => id === step.resourceId)!;
      if (step.action === "create") return create(r);
      const { id } = created.get(r.id)!;
      const target = { [`${r.kind}Id`]: id };
      switch (step.action) {
        case "configure": return configure(r, id, post);
        case "volume": {
          const v = r.volumes![step.index!]!;
          // Never attach a global volume supplied by name from another project.
          return post("mounts.create", {
            serviceType: r.kind, serviceId: id, type: "volume", volumeName: `blueprint-${id}-${v.name}`, mountPath: v.mountPath,
          });
        }
        case "env": return post(`${r.kind}.saveEnvironment`, {
          ...target, env: environment(compiled, r.id, created, (bytes) => randomBytes(bytes).toString("hex")),
          ...(r.kind === "application" ? { buildArgs: "", buildSecrets: "", createEnvFile: false } : {}),
        });
        case "domain": {
          const domain = r.domains[step.index!]!;
          return post("domain.create", {
            ...target, ...domain, certificateType: domain.https ? "letsencrypt" : "none",
            ...(r.kind === "compose" ? { domainType: "compose", serviceName: r.serviceName } : {}),
          });
        }
        case "deploy": return post(`${r.kind}.deploy`, target);
      }
    }

    for (const step of steps) {
      report?.({ ...step, status: "running" });
      let completed: StepResult;
      try {
        await perform(step);
        completed = { ...step, status: "success" };
      } catch {
        // A timeout may mean the operation completed. Never delete resources
        // automatically, and never include the upstream body or env in errors.
        const error = "Check Dokploy permissions, connection and resource settings.";
        completed = { ...step, status: "failed", error };
        result.ok = false;
        result.error = `Blueprint stopped at “${step.label}”. No further steps were started.`;
        result.rollback = [
          "No automatic deletion. Check the failed operation in Dokploy before retrying, including any queued deployments.",
          ...[...result.created].reverse().map((r) => `Review ${r.resourceId} (${r.kind} ${r.id}) and remove it only if unused.`),
        ];
      }
      result.steps.push(completed);
      report?.(completed);
      if (!result.ok) break;
    }
    return result;
  };
}

export async function applyBlueprint(options: ApplyOptions, request: Request) {
  return prepareApply(options)(request);
}
