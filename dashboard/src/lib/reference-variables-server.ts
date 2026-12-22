import "server-only";
import { unstable_rethrow } from "next/navigation";
import type { Engine, MountServiceType } from "./dokploy";
import { buildDatabaseReferenceVariables } from "./database-reference-variables";
import { entryLogSecrets } from "./log-secret-policy";
import { filledInLinks, linkedAppNames, readReferenceEnvironment, storeReferenceEnvironment, ReferenceVariableError } from "./reference-environment";
import { resolveReferenceVariables, type ReferenceTarget } from "./resolve-reference-variables";
import { variableValues } from "./shared-variables";

type Request = <T>(path: string, init?: { method?: "GET" | "POST"; body?: unknown }) => Promise<T>;
interface Detail {
  name?: string;
  appName?: string;
  env?: string | null;
  databaseUser?: string | null;
  databaseName?: string | null;
  databasePassword?: string | null;
  databaseRootPassword?: string | null;
  externalPort?: number | null;
  serverId?: string | null;
  server?: { ipAddress?: string | null } | null;
  buildArgs?: string | null;
  buildSecrets?: string | null;
  createEnvFile?: boolean | null;
}
interface Environment {
  environmentId: string;
  [key: string]: unknown;
}
interface Project { projectId: string; env?: string | null; environments: Environment[] }
const types = ["application", "compose", "postgres", "mysql", "mariadb", "mongo", "redis"] as const;
// Dokploy supplies these at deployment (some only for previews, engine options
// or stacks with random names). It cannot fill in DOCKER_CONFIG itself.
// Preserve their native evaluation without fetching or copying their values.
const nativeSelfKeys: Record<MountServiceType, readonly string[]> = {
  application: ["DOKPLOY_DEPLOY_URL"],
  compose: ["APP_NAME", "COMPOSE_PROJECT_NAME", "COMPOSE_PREFIX"],
  postgres: ["POSTGRES_DB", "POSTGRES_USER", "POSTGRES_PASSWORD"],
  mysql: ["MYSQL_DATABASE", "MYSQL_USER", "MYSQL_PASSWORD", "MYSQL_ROOT_PASSWORD"],
  mariadb: ["MARIADB_DATABASE", "MARIADB_USER", "MARIADB_PASSWORD", "MARIADB_ROOT_PASSWORD"],
  mongo: ["MONGO_INITDB_ROOT_USERNAME", "MONGO_INITDB_ROOT_PASSWORD", "MONGO_INITDB_DATABASE"],
  redis: ["REDIS_PASSWORD"],
};
const members = (env: Environment, type: MountServiceType): { id: string; type: MountServiceType }[] =>
  ((env[type === "application" ? "applications" : type] ?? []) as Record<string, string>[])
    .map((item) => ({ id: item[`${type}Id`], type }));

function publicHost(detail: Detail): string | null {
  if (detail.serverId) return detail.server?.ipAddress?.trim() || null;
  if (process.env.SWITCHYARD_HOST_IP?.trim()) return process.env.SWITCHYARD_HOST_IP.trim();
  try { return process.env.DOKPLOY_ORIGIN ? new URL(process.env.DOKPLOY_ORIGIN).hostname : null; }
  catch { return null; }
}

/** All I/O uses the caller's Dokploy session. Never fetch targets outside its scope. */
export async function prepareReferenceEnvironment(
  request: Request,
  type: MountServiceType,
  id: string,
  stored: string,
): Promise<string> {
  try {
    const source = readReferenceEnvironment(stored);
    if (!Object.values(variableValues(source)).some((value) => value.includes("${{"))) return source;
    const tree = await request<Project[]>("project.all");
    const project = tree.find((p) => p.environments.some((e) => members(e, type).some((s) => s.id === id)));
    const environment = project?.environments.find((e) => members(e, type).some((s) => s.id === id));
    if (!project || !environment) throw new ReferenceVariableError("Service not found or access denied. Refresh the workspace before editing references.");

    const local = variableValues(source);
    const crossService = Object.values(local).some((value) => [...value.matchAll(/\$\{\{(.*?)\}\}/g)].some((match) =>
      match[1].includes(".") && !/^(project|environment|vault)\./.test(match[1]) && !Object.hasOwn(local, match[1])));
    const shared = await request<{ env?: string | null }>(`environment.one?environmentId=${encodeURIComponent(environment.environmentId)}`);
    // Shared variables can themselves contain a managed database reference.
    const needsTargets = crossService || [project.env, shared.env].some((env) => env?.includes("${{"));
    let current = "";
    const targets = needsTargets ? await Promise.all(types.flatMap((kind) => members(environment, kind)).map(async (ref): Promise<ReferenceTarget | null> => {
      let detail: Detail;
      try {
        detail = await request<Detail>(`${ref.type}.one?${ref.type}Id=${encodeURIComponent(ref.id)}`);
      } catch (error) {
        unstable_rethrow(error);
        // A restricted sibling must not block a reference to an accessible one.
        // Never suppress expiration redirects or failure to read the consumer.
        if ((ref.type !== type || ref.id !== id) && error && typeof error === "object"
          && "status" in error && error.status === 403) return null;
        throw error;
      }
      if (ref.type === type && ref.id === id) current = detail.env ?? "";
      const database = ref.type !== "application" && ref.type !== "compose";
      let cached: Record<string, string> | undefined;
      return { id: `${ref.type}:${ref.id}`, name: detail.name ?? "", appName: detail.appName ?? "", database,
        appNames: linkedAppNames(detail.env ?? ""),
        get variables() {
          if (cached) return cached;
          let variables = variableValues(ref.type === type && ref.id === id ? source : readReferenceEnvironment(detail.env ?? ""));
          if (!database) return cached = variables;
          // Missing credentials must never silently become a passwordless URL.
          const password = (ref.type === "mysql" || ref.type === "mariadb") && detail.databaseUser === "root"
            ? detail.databaseRootPassword : detail.databasePassword;
          if (typeof password !== "string") {
            throw new ReferenceVariableError(`Database "${detail.name ?? detail.appName ?? ref.type}" credentials are unavailable. Check access to the database before deploying.`);
          }
          variables = { ...variables, ...buildDatabaseReferenceVariables({
            engine: ref.type as Engine,
            appName: detail.appName ?? "",
            databaseUser: detail.databaseUser ?? null,
            databaseName: detail.databaseName ?? null,
            externalPort: detail.externalPort,
          }, password, publicHost(detail)) };
          return cached = variables;
        },
      };
    })) : [];
    const services = targets.filter((target): target is ReferenceTarget => target !== null);
    // A new copy remembers nothing itself yet, but its text has what the original remembers.
    const last = current || stored;
    const appNames = linkedAppNames(last);
    const fillIn = (filledIn = new Map<string, string>()) => storeReferenceEnvironment(source, resolveReferenceVariables(source, {
      services, project: project.env ?? "", environment: shared.env ?? "", nativeSelfKeys: nativeSelfKeys[type], appNames, filledIn,
    }), appNames, filledIn);
    try {
      return fillIn();
    } catch (error) {
      // Dokploy leaves out services that a member may not see. Links to them keep their values.
      const person = await request<{ role?: string } | null>("user.get").catch((failure) => {
        unstable_rethrow(failure);
        return null;
      });
      if (!person?.role || person.role === "owner" || person.role === "admin") throw error;
      return fillIn(filledInLinks(last));
    }
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof ReferenceVariableError) throw error;
    // Backend bodies can echo any of the raw or generated credentials.
    throw new Error("Could not prepare variable references. Check your session and access to the services in this environment.");
  }
}

/**
 * Persist before queuing: Dokploy's asynchronous worker reads the env later.
 * Returns the service's secret values, which an error message must not show.
 */
export async function prepareReferenceDeployment(request: Request, type: MountServiceType, id: string): Promise<string[]> {
  try {
    const detail = await request<Detail>(`${type}.one?${type}Id=${encodeURIComponent(id)}`);
    const stored = detail.env ?? "";
    const env = await prepareReferenceEnvironment(request, type, id, stored);
    if (env !== stored) await request(`${type}.saveEnvironment`, { method: "POST", body: {
      [`${type}Id`]: id, env,
      ...(type === "application" ? {
        buildArgs: detail.buildArgs ?? "", buildSecrets: detail.buildSecrets ?? "", createEnvFile: detail.createEnvFile ?? false,
      } : {}),
    } });
    const values = [env, detail.buildArgs, detail.buildSecrets].flatMap((text) => Object.values(variableValues(text ?? "")));
    return entryLogSecrets([...Object.entries(detail), ...values.map((value) => ["SECRET", value] as const)]);
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof ReferenceVariableError) throw error;
    throw new Error("Could not prepare deployment variables. Check your session and service access, then retry.");
  }
}
