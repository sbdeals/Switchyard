import "server-only";
import { createHash } from "node:crypto";
import { load } from "js-yaml";
import { unstable_rethrow } from "next/navigation";
import { environmentAppPort, resolveAppPort } from "../../app-port";
import { removeManagedAppPortMarker } from "../../app-port-env";
import { autoDetectAppBuilder } from "../../builder-auto";
import { validateComposeFile } from "../../compose-validation";
import { CONTEXT_ID } from "../../context-graph/project";
import { readImageExposedPorts } from "../../docker";
import { resolveDefaultGitBranch } from "../../dockerfile-detection";
import { validatePublicGitUrl } from "../../dockerfile-git-http";
import {
  applicationAction, composeAction, createApplication, createComposeDomain, createDatabase, createDomain,
  databaseAction, deployTemplate, ensureAutoDomain, generateHostFor, listTemplates, patchServiceEnvironment,
  request, requireServiceOwnership, setAppDockerSource, setAppGitSource, type DokployTemplate, type MountServiceType,
} from "../../dokploy";
import { ENGINES, ENGINE_META } from "../../engines";
import { parseImageReference } from "../../image-ref";
import { randomPassword } from "../../names";
import { setVariable } from "../../shared-variables";
import { canEditWorkspace } from "../../workspace-access";
import { AgentError, conflict, forbidden } from "../errors";
import { variableAssignments } from "./configuration";
import type { ToolContext, ToolHandlers, ToolInput, ToolResult } from "./contract";

type Scope = { projectId: string; environmentId: string };

function invalid(message: string): never {
  throw new AgentError(400, message);
}

function text(value: unknown, limit: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > limit || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) {
    invalid("Enter a nonempty value within the field length limit.");
  }
  return value.trim();
}

export function target(ctx: ToolContext, project: unknown): Scope {
  ctx.signal.throwIfAborted();
  const { projectId, projectName, snapshot } = ctx;
  if (!ctx.actorId || !canEditWorkspace(ctx.role) || snapshot.scope.projectId !== projectId ||
      snapshot.scope.environmentId !== ctx.environmentId) forbidden();
  if (project !== undefined) {
    const ref = text(project, 80);
    if (ref !== projectId && ref.toLowerCase() !== projectName.toLowerCase()) forbidden();
  }
  const environmentId = ctx.environment();
  if (typeof environmentId !== "string" || !CONTEXT_ID.test(environmentId) ||
      (ctx.environmentId !== undefined && ctx.environmentId !== environmentId)) forbidden();
  return { projectId, environmentId };
}

async function findTemplate(input: ToolInput) {
  const ref = text(input.id, 120).toLowerCase();
  let catalogue: DokployTemplate[];
  try { catalogue = await listTemplates(); }
  catch (error) {
    unstable_rethrow(error);
    if (error && typeof error === "object" && "status" in error && (error.status === 401 || error.status === 403)) forbidden();
    throw new AgentError(409, "The catalog is unavailable. Try again later.");
  }
  if (!catalogue.length || catalogue.some((item) => typeof item?.id !== "string" || typeof item.name !== "string")) {
    throw new AgentError(409, "The catalog is unavailable. Try again later.");
  }
  const ids = catalogue.filter((item) => item.id.toLowerCase() === ref);
  const matches = ids.length ? ids : catalogue.filter((item) => item.name.toLowerCase() === ref);
  if (matches.length !== 1 || !CONTEXT_ID.test(matches[0].id)) {
    invalid("Select a unique template ID from find_in_catalogue.");
  }
  const template = matches[0];
  if (typeof template.version !== "string" || !/^[\w.+-]{1,80}$/.test(template.version)) {
    invalid("The selected template has no verifiable version.");
  }
  return template;
}

function stamp(name: string, scope: Scope, template?: DokployTemplate) {
  return createHash("sha256").update(JSON.stringify([
    name, scope.projectId, scope.environmentId, template?.id, template?.version, template?.name,
  ])).digest("hex");
}

/** The dispatcher binds the input. This also binds the chosen environment and the version available for the catalog ID. */
export async function addStamp(name: string, input: ToolInput, ctx: ToolContext): Promise<string> {
  const scope = target(ctx, input.project);
  const template = name === "add_from_catalogue" ? await findTemplate(input) : undefined;
  return stamp(name, scope, template);
}

function reviewed(name: string, input: ToolInput, ctx: ToolContext) {
  const scope = target(ctx, input.project);
  if (ctx.expectedStamp !== undefined && ctx.expectedStamp !== stamp(name, scope)) conflict();
  return scope;
}

export function portNumber(value: unknown) {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
    invalid("Enter a port from 1 to 65535.");
  }
  return value;
}

export function settings(input: unknown) {
  const entries = variableAssignments(input);
  const explicitPort = entries.some(([key]) => key === "PORT");
  const merge = (current: string) => entries.reduce((env, [key, value]) => setVariable(env, key, value), current);
  // Check dotenv round-tripping before creating a resource. Patch the current
  // contents under Dokploy's variable lock to preserve generated assignments.
  const env = merge("");
  return {
    env,
    async apply(type: "application" | "compose", id: string, scope: Scope) {
      if (entries.length) await patchServiceEnvironment(type, id, scope, true, (current) => ({
        env: merge(type === "application" && explicitPort ? removeManagedAppPortMarker(current) : current), result: undefined,
      }));
    },
  };
}

async function inspect(ctx: ToolContext, scope: Scope, type: MountServiceType, id: string) {
  ctx.signal.throwIfAborted();
  if (typeof id !== "string" || !CONTEXT_ID.test(id) || Object.hasOwn(Object.prototype, id) ||
      ctx.snapshot.services.some((s) => s.serviceId === id)) forbidden();
  await requireServiceOwnership(type, id, scope);
  const row = await request<Record<string, unknown>>(`${type}.one?${type}Id=${encodeURIComponent(id)}`, { signal: ctx.signal });
  if (row?.[`${type}Id`] !== id || row.environmentId !== scope.environmentId) forbidden();
  function relation(value: unknown) {
    if (value == null) return;
    if (typeof value !== "object" || Array.isArray(value)) forbidden();
    return value as Record<string, unknown>;
  }
  const env = relation(row.environment);
  for (const item of [row, env, relation(env?.project)]) {
    if (item && ((item.environmentId !== undefined && item.environmentId !== scope.environmentId) ||
        (item.projectId !== undefined && item.projectId !== scope.projectId) ||
        (item.organizationId !== undefined && item.organizationId !== ctx.organizationId))) forbidden();
  }
  ctx.signal.throwIfAborted();
  return type === "compose" ? row.composeStatus : row.applicationStatus;
}

/** Only a newly created and independently verified ID may receive follow-up writes. */
async function provision(
  ctx: ToolContext, scope: Scope, type: MountServiceType, name: string, create: () => Promise<string>,
  configure?: (id: string) => Promise<string | undefined>,
): Promise<ToolResult> {
  if (!/[\p{L}\p{N}]/u.test(name) || /[<>"\x60$\\/]/.test(name)) invalid("Choose a short service name.");
  const taken = ctx.snapshot.services.some((s) => s.environmentId === scope.environmentId &&
    [s.name, s.appName, s.serviceId].some((item) => item.toLowerCase() === name.toLowerCase()));
  if (taken) invalid("That name is in use in the selected environment. Choose another name.");
  let progress = "Creation could not be confirmed.";
  try {
    ctx.signal.throwIfAborted();
    const id = await create();
    await inspect(ctx, scope, type, id);
    progress = "The service was created, but setup is incomplete.";
    const host = await configure?.(id);
    if (configure) await inspect(ctx, scope, type, id);
    progress = "The service was created. Deployment could not be confirmed.";
    if (type === "application") await applicationAction(id, "deploy");
    else if (type === "compose") await composeAction(id, "deploy");
    else await databaseAction(type, id, "deploy");
    progress = "Deployment was requested. Status could not be checked.";
    const status = await inspect(ctx, scope, type, id);
    const service = ctx.redact(`${name} (${id})`);
    if (status === "error") return { ok: false, text: `Created ${service}. Dokploy reports a deployment error.` };
    const state = status === "done" ? "Dokploy reports deployment complete." : "Deployment requested.";
    return { ok: true, text: `Created ${service}. ${state}${host ? ` Host ${ctx.redact(host)}.` : ""} Check readiness with check_app.` };
  } catch (error) {
    unstable_rethrow(error);
    ctx.signal.throwIfAborted();
    if (error instanceof AgentError) throw error;
    if (error && typeof error === "object" && "status" in error && (error.status === 401 || error.status === 403)) forbidden();
    // An upstream exception may contain generated credentials or the Compose file.
    return { ok: false, text: `${progress} Refresh the workspace before retrying.` };
  }
}

export const addTools: ToolHandlers = {
  async add_app(input, ctx) {
    const scope = reviewed("add_app", input, ctx);
    const source = text(input.source, 400);
    const image = parseImageReference(source);
    let git: URL | undefined;
    if (!image) {
      try { git = validatePublicGitUrl(source); }
      catch { invalid("Supply a Docker image or public Git repository URL without credentials."); }
    }
    const derived = image?.repository.split("/").at(-1) ?? git?.pathname.split("/").filter(Boolean).at(-1)?.replace(/\.git$/, "");
    const name = text(input.name === undefined ? derived : input.name, 60);
    const port = portNumber(input.port);
    const variables = settings(input.variables);
    if (input.private !== undefined && typeof input.private !== "boolean") invalid("Choose whether to generate a domain.");
    return provision(ctx, scope, "application", name, () => createApplication(name, scope.environmentId), async (id) => {
      let dockerfilePort: number | undefined;
      if (git) {
        const deadline = Date.now() + 8000;
        const branch = await resolveDefaultGitBranch(git.href, undefined, deadline);
        await inspect(ctx, scope, "application", id);
        await setAppGitSource(id, git.href, branch.status === "resolved" ? branch.branch : "main", "/");
        dockerfilePort = await autoDetectAppBuilder(id, true, {
          deadline, ...(branch.status === "failed" ? { defaultBranchError: branch.reason } : {}),
        });
      } else await setAppDockerSource(id, source);
      ctx.signal.throwIfAborted();
      await variables.apply("application", id, scope);
      if (input.private) return;
      await inspect(ctx, scope, "application", id);
      const domain = await ensureAutoDomain(id, port, dockerfilePort);
      if (domain) return domain.host;
      // The auto-domain helper is inactive on desktop. Use the dashboard's
      // local ingress and the same container port precedence there.
      const local = await generateHostFor(name);
      const preferred = port ?? environmentAppPort(variables.env) ?? dockerfilePort;
      const exposedPorts = image && !preferred ? await readImageExposedPorts(source) : [];
      await inspect(ctx, scope, "application", id);
      await createDomain(id, { ...local, port: resolveAppPort({ port: preferred, image: image ? source : null, exposedPorts }) });
      return local.host;
    });
  },

  async add_database(input, ctx) {
    const scope = reviewed("add_database", input, ctx);
    const name = text(input.name, 60);
    const engine = ENGINES.find((kind) => kind === input.kind);
    if (!engine) invalid("Select a supported database engine.");
    const { image, versions } = ENGINE_META[engine];
    return provision(ctx, scope, engine, name, () => createDatabase({
      engine, name, environmentId: scope.environmentId, databaseUser: "app", databaseName: "app",
      databasePassword: randomPassword(28), dockerImage: `${image}:${versions[0]}`,
    }));
  },

  async add_stack(input, ctx) {
    const scope = reviewed("add_stack", input, ctx);
    const name = text(input.name, 60);
    const file = input.file;
    if (typeof file !== "string" || file.length > 60_000 || validateComposeFile(file, true)) {
      invalid("Use valid Compose YAML with a services mapping.");
    }
    const { services } = load(file) as { services: Record<string, unknown> };
    if (!Object.keys(services).length || Object.entries(services).some(([key, s]) =>
      !/^[\w.-]+$/.test(key) || !s || typeof s !== "object" || Array.isArray(s))) {
      invalid("Define at least one Compose service and supply a mapping for each service.");
    }
    const page = input.service === undefined ? undefined : text(input.service, 80);
    const port = portNumber(input.port);
    if ((page === undefined) !== (port === undefined) || (page && !Object.hasOwn(services, page))) {
      invalid("For a domain, specify a service in the Compose file and its port together.");
    }
    const variables = settings(input.variables);
    return provision(ctx, scope, "compose", name, async () => {
      // createCompose seeds the file immediately. Split creation and update so
      // the response is checked against the user's scope before the first edit.
      const created = await request<{ composeId: string; environmentId?: string; projectId?: string }>("compose.create", {
        method: "POST", body: { name, environmentId: scope.environmentId },
      });
      if ((created.environmentId !== undefined && created.environmentId !== scope.environmentId) ||
          (created.projectId !== undefined && created.projectId !== scope.projectId)) forbidden();
      return created.composeId;
    }, async (id) => {
      await request("compose.update", {
        method: "POST", body: { composeId: id, sourceType: "raw", composeFile: file, ...(page ? { isolatedDeployment: false } : {}) },
      });
      ctx.signal.throwIfAborted();
      await variables.apply("compose", id, scope);
      if (!page || !port) return;
      const domain = await generateHostFor(name);
      await inspect(ctx, scope, "compose", id);
      await createComposeDomain(id, page, domain.host, port, { https: domain.https, certificateType: domain.certificateType });
      return domain.host;
    });
  },

  async add_from_catalogue(input, ctx) {
    const scope = target(ctx, input.project);
    const template = await findTemplate(input);
    if (ctx.expectedStamp !== undefined && ctx.expectedStamp !== stamp("add_from_catalogue", scope, template)) conflict();
    return provision(ctx, scope, "compose", text(template.name, 120),
      () => deployTemplate(template.id, scope.environmentId, scope.projectId));
  },
};
