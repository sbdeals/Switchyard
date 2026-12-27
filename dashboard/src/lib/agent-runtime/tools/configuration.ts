import "server-only";
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { unstable_rethrow } from "next/navigation";
import { resolveAppPort } from "../../app-port";
import { removeManagedAppPortMarker, withoutManagedAppPort } from "../../app-port-env";
import { isPrivateIpv4, parseAutoDomainHost } from "../../auto-domains";
import type { ServiceContextNode } from "../../context-graph/types";
import {
  applicationAction, composeAction, createDomain, createMount, databaseAction, getServiceEnvironment,
  patchServiceEnvironment, readMounts, request, requireServiceOwnership, saveEnvironment, updateDomain,
  type AppDomain, type Engine,
} from "../../dokploy";
import { isValidDomainHost } from "../../domain-status";
import { checkDomainStatus } from "../../domain-status-network";
import { validateMount } from "../../mounts";
import { isValidPort } from "../../port-conflicts";
import { removeVariable, setVariable, variableValues } from "../../shared-variables";
import { keepOutsideChanges } from "../../variable-merge";
import { canEditWorkspace } from "../../workspace-access";
import { readReferenceEnvironment } from "../../reference-environment";
import { reviewServiceState, serviceType } from "../actions";
import { AgentError, conflict, forbidden } from "../errors";
import type { ToolContext, ToolHandler, ToolHandlers, ToolInput, ToolResult } from "./contract";
import { isPrivateVariable } from "./private-variable";

function invalid(message: string): never {
  throw new AgentError(400, message);
}

function requireAccess(ctx: ToolContext) {
  if (!ctx.actorId || !canEditWorkspace(ctx.role) || ctx.snapshot.scope.projectId !== ctx.projectId
      || ctx.snapshot.scope.environmentId !== ctx.environmentId) forbidden();
  ctx.signal.throwIfAborted();
}

// Upstream errors may contain an entire dotenv document, including the private answer.
function configuration(handler: ToolHandler): ToolHandler {
  return async (input, ctx) => {
    requireAccess(ctx);
    try {
      return await handler(input, ctx);
    } catch (error) {
      unstable_rethrow(error);
      ctx.signal.throwIfAborted();
      if (error instanceof AgentError) throw error;
      if (error && typeof error === "object" && "status" in error && (error.status === 401 || error.status === 403)) forbidden();
      return { ok: false, text: "The configuration change could not be confirmed. Check the service before retrying." };
    }
  };
}

function service(ctx: ToolContext, ref: unknown) {
  if (typeof ref !== "string" || !ref.trim() || ref.length > 120) invalid("Choose a service by name or ID.");
  const node = ctx.service(ref);
  if (ctx.environmentId && node.environmentId !== ctx.environmentId) forbidden();
  const scope = { projectId: ctx.projectId, environmentId: node.environmentId };
  return { node, scope, id: node.serviceId, type: serviceType(node) };
}

type Target = ReturnType<typeof service>;

async function deploy({ type, id, scope }: Target, ctx: ToolContext, saved: string): Promise<ToolResult> {
  try {
    await requireServiceOwnership(type, id, scope);
    ctx.signal.throwIfAborted();
    if (type === "application") await applicationAction(id, "deploy");
    else if (type === "compose") await composeAction(id, "deploy");
    else await databaseAction(type, id, "deploy");
    return { text: `${saved} Deployment requested. Use check_app to verify the running service.` };
  } catch (error) {
    unstable_rethrow(error);
    return { ok: false, text: `${saved} Deployment could not be confirmed. Check the service before retrying.` };
  }
}

function key(name: unknown): string {
  if (typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || Object.hasOwn(Object.prototype, name)) {
    invalid("Use a variable name containing letters, digits and underscores, starting with a letter or underscore.");
  }
  return name;
}

type Edit = { set: [string, string][]; remove: string[]; databaseReference?: string };

function editVariables(source: string, { set, remove, databaseReference }: Edit, node: ServiceContextNode) {
  const visible = variableValues(node.kind === "application" ? withoutManagedAppPort(source) : source);
  // The public resolver gives a local dotted key precedence over a sibling reference.
  if (databaseReference && Object.hasOwn(visible, databaseReference)) invalid("A local variable shadows the database reference.");
  if (remove.some(name => !Object.hasOwn(visible, name))) invalid("A variable to remove is missing. Check the service variables.");
  let env = source;
  for (const [name, value] of set) {
    if (name === "PORT" && node.kind === "application") env = removeManagedAppPortMarker(env);
    env = setVariable(env, name, value);
  }
  for (const name of remove) env = removeVariable(env, name);
  return { env: env === source ? undefined : env, result: env !== source };
}

async function reviewConfiguration(target: Target, edit?: Edit, resolve = true) {
  const { detail, version } = await reviewServiceState(target.scope.projectId, target.node);
  if (!resolve) return { stamp: await version(), source: undefined };
  const source = readReferenceEnvironment(typeof detail.env === "string" ? detail.env : "");
  const proposed = edit && editVariables(source, edit, target.node).env;
  return { stamp: await version(proposed ?? source), source };
}

async function configureVariables(target: Target, ctx: ToolContext, edit: Edit, saved: string, redeploy = false, review = edit) {
  const { type, id, scope, node } = target;
  const reviewed = ctx.expectedStamp === undefined ? undefined : await reviewConfiguration(target, review);
  if (reviewed && reviewed.stamp !== ctx.expectedStamp) conflict();
  let changed: boolean;
  if (type === "application" || type === "compose") {
    changed = await patchServiceEnvironment(type, id, scope, true, source => {
      ctx.signal.throwIfAborted();
      if (reviewed && source !== reviewed.source) conflict();
      return editVariables(source, edit, node);
    });
  } else {
    // The database API accepts full documents only. Keep unrelated concurrent edits.
    await requireServiceOwnership(type, id, scope);
    const loaded = await getServiceEnvironment(type, id);
    if (reviewed && loaded !== reviewed.source) conflict();
    const { env } = editVariables(loaded, edit, node);
    changed = env !== undefined;
    if (env !== undefined) {
      const current = await getServiceEnvironment(type, id);
      if (reviewed && current !== reviewed.source) conflict();
      const next = keepOutsideChanges(loaded, current, env);
      await requireServiceOwnership(type, id, scope);
      ctx.signal.throwIfAborted();
      await saveEnvironment(type, id, next);
    }
  }
  if (!changed && !redeploy) return { text: "The settings already match. No deployment was requested." };
  return deploy(target, ctx, saved);
}

const address: Record<Engine, string> = {
  postgres: "DATABASE_URL", mysql: "MYSQL_URL", mariadb: "MYSQL_URL", mongo: "MONGO_URL", redis: "REDIS_URL",
};

function connection({ app, database, variable }: ToolInput, ctx: ToolContext) {
  const consumer = service(ctx, app);
  const db = service(ctx, database);
  const { engine, appName } = db.node;
  if (consumer.node.kind === "database" || db.node.kind !== "database" || !engine) {
    invalid("Choose an application or Compose stack first, then a database.");
  }
  if (consumer.scope.environmentId !== db.scope.environmentId) invalid("The app and database must share an environment.");
  const alias = appName.toLowerCase();
  if (!/^[\w.-]+$/.test(appName) || /^(project|environment|vault)(\.|$)/.test(alias)
      || ctx.snapshot.services.some(other => other.environmentId === db.scope.environmentId && other.serviceId !== db.id
        && [other.appName, other.name].some(name => name.toLowerCase() === alias))) {
    invalid("The database needs a unique service name for references.");
  }
  const name = variable === undefined ? (engine === "redis" || engine === "mongo" ? address[engine] : "DATABASE_URL") : key(variable);
  if (name.length > 80) invalid("Choose a variable name of at most 80 characters.");
  // Resolution happens inside the authenticated save and deploy. Never read a password here.
  const databaseReference = `${appName}.${address[engine]}`;
  const reference = `\${{${databaseReference}}}`;
  const edit: Edit = { set: [[name, reference]], remove: [], databaseReference };
  return { consumer, db, edit };
}

const connect = configuration(async (input, ctx) => {
  const { consumer, db, edit } = connection(input, ctx);
  await requireServiceOwnership(db.type, db.id, db.scope);
  ctx.signal.throwIfAborted();
  return configureVariables(consumer, ctx, edit, "Database reference saved.", true);
});

export function variableAssignments(set: unknown = {}): [string, string][] {
  if (!set || typeof set !== "object" || Array.isArray(set)) invalid("Provide a mapping of variable names to text.");
  return Object.entries(set).map(([name, value]): [string, string] => {
    key(name);
    if (typeof value !== "string" || /[\r\n\0\u2028\u2029]/.test(value)) invalid("Each setting must be a single line of text.");
    if (isPrivateVariable(name, value)) {
      invalid("Use ask_for_secret for credentials or supply a variable reference.");
    }
    return [name, value];
  });
}

function settingsEdit({ set, remove = [] }: ToolInput): Edit {
  if (!Array.isArray(remove)) invalid("Provide a list of variable names to remove.");
  const names = [...new Set(remove.map(key))];
  const assignments = variableAssignments(set);
  if (assignments.some(([name]) => names.includes(name))) invalid("Set or remove each variable only once.");
  if (!assignments.length && !names.length) invalid("Choose at least one variable to set or remove.");
  return { set: assignments, remove: names };
}

const setVariables = configuration(async (input, ctx) => {
  return configureVariables(service(ctx, input.app), ctx, settingsEdit(input), "Settings saved.");
});

// Restore line breaks removed by a one-line private input when pasting a PEM key.
function keyLines(value: string) {
  if (/[\r\n]/.test(value)) return value;
  return value.replace(/(-----BEGIN [A-Z\d ]+-----)([A-Za-z\d+/=\s]+)(-----END [A-Z\d ]+-----)\s*/g,
    (_, begin: string, body: string, end: string) =>
      [begin, ...body.replace(/\s/g, "").match(/.{1,64}/g) ?? [], end, ""].join("\n")).replace(/\n$/, "");
}

// The user supplies the literal after review. Resolve every other reference in
// the proposed document without ever including the private answer in a stamp.
function secretEdit(name: string): Edit {
  return { set: [[name, "private-input"]], remove: [] };
}

const askForSecret = configuration(async (input, ctx) => {
  if (Object.keys(input).some(name => !["app", "name", "why"].includes(name))
      || typeof input.why !== "string" || !input.why.trim() || input.why.length > 300) {
    invalid("Provide only the app, variable name and reason. The user supplies the value privately.");
  }
  const target = service(ctx, input.app);
  const name = key(input.name);
  const answer = Object.hasOwn(ctx.fields, name) ? ctx.fields[name] : undefined;
  if (name.length > 80 || typeof answer !== "string" || !answer.trim() || answer.includes("\0") || answer.includes("${{")) {
    invalid("Provide a literal value in the private field for this variable.");
  }
  return configureVariables(target, ctx, { set: [[name, keyLines(answer)]], remove: [] }, "Private setting saved.", true, secretEdit(name));
});

interface ApplicationRoutes {
  applicationId: string;
  environmentId: string;
  projectId?: string;
  domains: (AppDomain & { applicationId?: string; composeId?: string | null })[];
  sourceType?: string;
  dockerImage?: string | null;
  env?: string | null;
}

async function routes({ id, scope }: Target, ctx: ToolContext) {
  await requireServiceOwnership("application", id, scope);
  const detail = await request<ApplicationRoutes>(`application.one?applicationId=${encodeURIComponent(id)}`, { signal: ctx.signal });
  if (detail.applicationId !== id || detail.environmentId !== scope.environmentId
      || (detail.projectId !== undefined && detail.projectId !== scope.projectId) || !Array.isArray(detail.domains)
      || detail.domains.some(d => d.composeId != null || (d.applicationId != null && d.applicationId !== id))) forbidden();
  return detail;
}

function publicHost(host: string) {
  if (/\.(localhost|local|lan|home|internal|home\.arpa|fritz\.box)$/.test(host)) return false;
  const ip = parseAutoDomainHost(host)?.ip ?? host;
  return !(/^\d+\.\d+\.\d+\.\d+$/.test(ip) && isPrivateIpv4(ip))
    && !/(^|[.-])127([.-])\d{1,3}\2\d{1,3}\2\d{1,3}\.(sslip\.io|traefik\.me)$/.test(host);
}

const makePublic = configuration(async ({ app, domain, port }, ctx) => {
  const target = service(ctx, app);
  if (target.type !== "application") invalid("Choose an application for this domain.");
  const host = typeof domain === "string" ? domain.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/\.$/, "") : "";
  if (!host.includes(".") || host.includes(":") || !isValidDomainHost(host)) invalid("Enter a domain such as shop.example.com.");
  if (port !== undefined && (typeof port !== "number" || !isValidPort(port))) invalid("Use a whole port number from 1 to 65535.");
  if (ctx.snapshot.services.some(s => s.serviceId !== target.id && s.domains.some(h => h.toLowerCase() === host))) {
    invalid("Another service already uses this domain.");
  }
  const detail = await routes(target, ctx);
  const matches = detail.domains.filter(d => d.host.toLowerCase() === host);
  const current = matches[0];
  if (matches.length > 1 || current?.enabled === false || (current?.path && current.path !== "/")) {
    invalid("Review this domain's existing routes in Networking.");
  }
  const primary = detail.domains.find(d => d.enabled !== false && d.port && isValidPort(d.port));
  const chosen = port ?? current?.port ?? resolveAppPort({
    port: primary?.port, env: detail.env, image: detail.sourceType === "docker" ? detail.dockerImage : null,
  });
  ctx.signal.throwIfAborted();
  if (current) {
    if (current.port === chosen) return { text: "This domain already has the requested route." };
    if (!current.port || !current.domainId) invalid("Review the existing domain in Networking.");
    await updateDomain(current.domainId, { applicationId: target.id, expectedPort: current.port, port: chosen });
  } else {
    const https = publicHost(host);
    await createDomain(target.id, { host, port: chosen, https, certificateType: https ? "letsencrypt" : "none" });
  }
  // Inspect only the route read back from this user's application. Never probe a model-provided URL.
  const saved = (await routes(target, ctx)).domains.find(d => d.enabled !== false && d.host.toLowerCase() === host
    && d.port === chosen && (!d.path || d.path === "/"));
  if (!saved?.domainId) return { ok: false, text: "The domain change was requested. Check Networking to confirm the route." };
  const status = await checkDomainStatus({
    serviceType: "application", serviceId: target.id, domainId: saved.domainId,
    host: saved.host, https: saved.https === true, path: "/", expectedIps: [],
  });
  const protocol = saved.https ? "HTTPS" : "HTTP";
  return { text: status.level === "ok" ? `Domain saved. The host responded over ${protocol}.`
    : `Domain saved. Check DNS and ${protocol} readiness in Networking before sharing it.` };
});

function deploysStorage(node: ServiceContextNode) {
  return node.status === "idle" && !node.deployments.length && (node.health === "not-running" || node.health === "unavailable");
}

export async function configurationStamp(
  name: "connect" | "set_variables" | "ask_for_secret" | "add_storage", input: ToolInput, ctx: ToolContext,
) {
  requireAccess(ctx);
  const target = service(ctx, input.app);
  const edit = name === "connect" ? connection(input, ctx).edit
    : name === "set_variables" ? settingsEdit(input)
    : name === "ask_for_secret" ? secretEdit(key(input.name)) : undefined;
  return (await reviewConfiguration(target, edit, name !== "add_storage" || deploysStorage(target.node))).stamp;
}

const addStorage = configuration(async ({ app, path }, ctx) => {
  const target = service(ctx, app);
  const { node, type, id, scope } = target;
  if (type === "compose") invalid("Declare persistent storage in the Compose file.");
  const paths = typeof path === "string" && path.length <= 400 ? [...new Set(path.split(/[\s,]+/).filter(Boolean))] : [];
  if (!paths.length || paths.some(p => !/^\/[\w.-]+(?:\/[\w.-]+)*$/.test(p) || p.includes("..")
      || posix.resolve("/", p) !== p || /^\/(?:proc|sys|dev|etc)(?:\/|$)/.test(p))) {
    invalid("Choose absolute folders inside the service, such as /app/data.");
  }
  await requireServiceOwnership(type, id, scope);
  const existing = await readMounts(type, id);
  const seen = existing.map(m => posix.resolve("/", m.mountPath));
  // Validate the full batch first and never attach a user-named or pre-existing host volume.
  const mounts = paths.map(mountPath => {
    const mount = { type: "volume" as const, mountPath, volumeName: `switchyard-${randomUUID()}` };
    if (validateMount(mount, existing) || seen.some(p => p === "/" || p.startsWith(mountPath + "/") || mountPath.startsWith(p + "/"))) {
      invalid("A folder overlaps another mount. Check Volumes and mounts.");
    }
    seen.push(mountPath);
    return { serviceType: type, serviceId: id, ...mount };
  });
  // Mounts are saved individually. Do not deploy an incomplete or unverified batch.
  if (ctx.expectedStamp !== undefined &&
      (await reviewConfiguration(target, undefined, deploysStorage(node))).stamp !== ctx.expectedStamp) conflict();
  const incomplete = { ok: false, text: "Some mounts may have been saved. Check Volumes and mounts before deploying or retrying." };
  try {
    for (const mount of mounts) {
      await requireServiceOwnership(type, id, scope);
      ctx.signal.throwIfAborted();
      await createMount(mount);
    }
    await requireServiceOwnership(type, id, scope);
    ctx.signal.throwIfAborted();
    const saved = await readMounts(type, id);
    if (!mounts.every(m => saved.some(s => s.type === "volume" && s.mountPath === m.mountPath && s.volumeName === m.volumeName))) {
      return incomplete;
    }
  } catch (error) {
    unstable_rethrow(error);
    ctx.signal.throwIfAborted();
    return incomplete;
  }
  // This public API can attach volumes but cannot migrate a running container's writable layer.
  if (!deploysStorage(node)) {
    return { text: "New volumes saved for the next deployment. Existing files have not been copied. Back up the folders before redeploying." };
  }
  return deploy(target, ctx, "New persistent volumes saved.");
});

export const configurationTools: ToolHandlers = {
  connect, set_variables: setVariables, ask_for_secret: askForSecret, make_public: makePublic, add_storage: addStorage,
};
