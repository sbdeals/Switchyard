import "server-only";
import { createHash } from "node:crypto";
import type { ServiceContextNode } from "../../context-graph/types";
import { containsSwitchyardCredential } from "../../credential-pattern";
import {
  applicationAction, composeAction, createProject, databaseAction, listProjects, loadWorkspace,
  rollbackToDeployment, type Action, type Service,
} from "../../dokploy";
import { projectInventoryKey, projectResources } from "../../project-settings";
import { deleteProjectSettings, getProjectSettings } from "../../project-settings-server";
import { readReferenceEnvironment } from "../../reference-environment";
import { isServiceTransitioning, resolveServiceState } from "../../service-meta";
import { releaseSnapshots } from "../../site-publisher/releases";
import { validId } from "../../site-publisher/validation";
import { canAdministerWorkspace, canEditWorkspace } from "../../workspace-access";
import { reviewServiceState } from "../actions";
import { AgentError, conflict, forbidden } from "../errors";
import type { ToolContext, ToolHandler, ToolHandlers, ToolInput } from "./contract";

const failed = (text: string) => ({ ok: false, text });

function requireAccess(ctx: ToolContext) {
  ctx.signal.throwIfAborted();
  const { scope } = ctx.snapshot;
  if (!ctx.actorId || !canEditWorkspace(ctx.role) || scope.projectId !== ctx.projectId ||
      scope.environmentId !== ctx.environmentId) forbidden();
}

function rethrowKnown(error: unknown, ctx: ToolContext) {
  ctx.signal.throwIfAborted();
  if (error instanceof AgentError) throw error;
  if (error && typeof error === "object" && "status" in error && (error.status === 401 || error.status === 403)) forbidden();
}

function checked(run: ToolHandler): ToolHandler {
  return async (input, ctx) => {
    requireAccess(ctx);
    try {
      return await run(input, ctx);
    } catch (error) {
      // Upstream errors can include the body of a write, credentials or arbitrary service output.
      rethrowKnown(error, ctx);
      return failed("Could not confirm the operation. Check the workspace before trying again.");
    }
  };
}

function target(app: unknown, ctx: ToolContext): ServiceContextNode {
  if (typeof app !== "string" || !app.trim() || app.length > 120) throw new AgentError(400, "Choose an app.");
  const node = ctx.service(app);
  if (ctx.environmentId !== undefined && node.environmentId !== ctx.environmentId) forbidden();
  return node;
}

/** Refresh only the selected service, under the request's original grant. Keep its
 * ID across both halves of a restart, even if the same name is reused elsewhere. */
async function fresh(node: ServiceContextNode, ctx: ToolContext, includeRuntime = false) {
  ctx.signal.throwIfAborted();
  const { services } = await loadWorkspace({
    scope: { projectId: ctx.projectId, environmentId: node.environmentId },
    serviceIds: [node.serviceId], includeRuntime,
  });
  const [service] = services;
  if (services.length !== 1 || service.id !== node.serviceId || service.projectId !== ctx.projectId ||
      service.environmentId !== node.environmentId || service.kind !== node.kind ||
      (service.kind === "database" && service.engine !== node.engine) ||
      (node.appName && service.appName !== node.appName) ||
      ctx.redact(service.name).replace(/[\n<>\x60]/g, " ").slice(0, 128) !== node.name) forbidden();
  ctx.signal.throwIfAborted();
  return service;
}

async function apply(service: Service, action: Action) {
  if (service.kind === "application") return applicationAction(service.id, action);
  if (service.kind === "compose") return composeAction(service.id, action);
  return databaseAction(service.engine, service.id, action);
}

async function serviceVersion(node: ServiceContextNode, ctx: ToolContext, deploy: boolean) {
  const { detail, version } = await reviewServiceState(ctx.projectId, node);
  // Power operations and image rollback do not rematerialize references. They
  // must still work when a broken reference prevents a new deployment.
  return version(deploy && typeof detail.env === "string" ? readReferenceEnvironment(detail.env) : undefined);
}

export async function lifecycleStamp(name: "deploy_again" | "app_power", input: ToolInput, ctx: ToolContext) {
  requireAccess(ctx);
  return serviceVersion(target(input.app, ctx), ctx, name === "deploy_again");
}

async function reviewed(node: ServiceContextNode, ctx: ToolContext, deploy: boolean) {
  const service = await fresh(node, ctx, !deploy);
  if (ctx.expectedStamp !== undefined && ctx.expectedStamp !== await serviceVersion(node, ctx, deploy)) conflict();
  ctx.signal.throwIfAborted();
  return service;
}

async function previousImage(app: unknown, ctx: ToolContext): Promise<{ snapshot: string; stamp: string } | ReturnType<typeof failed>> {
  const node = target(app, ctx);
  const service = await fresh(node, ctx);
  if (service.kind !== "application") return failed("Only applications have restorable image releases.");
  if (isServiceTransitioning(service.status, service.runtime, service)) return failed("Wait for the current deployment to finish.");
  // Match the publisher's successful-release and unique-handle rules. A date
  // tie cannot tell us which release came before the other.
  const unavailable = failed("No unambiguous earlier successful image is available for rollback.");
  const { deployments } = service;
  if (deployments.some(row => row.status === "done" &&
    (!validId(row.deploymentId) || !Number.isFinite(Date.parse(row.createdAt))))) return unavailable;
  const releases = releaseSnapshots(deployments);
  const previous = releases.find(row => row.restorable);
  if (!previous || releases.filter(row => row.createdAt === previous.createdAt).length !== 1 ||
      releases[0].createdAt === releases[1].createdAt) return unavailable;
  const snapshot = deployments.find(row => row.deploymentId === previous.id)?.rollbackId;
  if (!snapshot) return unavailable;
  const stamp = createHash("sha256").update(JSON.stringify([
    service.projectId, service.environmentId, service.id, releases[0].id, releases[0].createdAt,
    previous.id, previous.createdAt, snapshot, await serviceVersion(node, ctx, false),
  ])).digest("hex");
  return { snapshot, stamp };
}

export async function rollbackStamp(input: ToolInput, ctx: ToolContext): Promise<string> {
  requireAccess(ctx);
  const image = await previousImage(input.app, ctx).catch(error => {
    rethrowKnown(error, ctx);
    throw new AgentError(409, "Could not verify the rollback image. Refresh the app and try again.");
  });
  if ("text" in image) throw new AgentError(409, image.text);
  return image.stamp;
}

async function selectedProject(ctx: ToolContext) {
  const projects = await listProjects();
  const matches = projects.filter(project => project.projectId === ctx.projectId);
  if (matches.length !== 1 || matches[0].name !== ctx.projectName ||
      (ctx.environmentId !== undefined &&
        matches[0].environments.filter(env => env.environmentId === ctx.environmentId).length !== 1)) forbidden();
  ctx.signal.throwIfAborted();
  return { projects, selected: matches[0] };
}

export const lifecycleTools: ToolHandlers = {
  app_power: checked(async ({ app, action }, ctx) => {
    if (action !== "start" && action !== "stop" && action !== "restart") return failed("Choose start, stop or restart.");
    const node = target(app, ctx);
    const service = await reviewed(node, ctx, false);
    const state = resolveServiceState(service.status, service.runtime, service);
    const off = state === "idle" || state === "stopped";
    if (action === "stop" && off) return failed("Dokploy shows this app as stopped or idle. No request was sent.");
    if (action === "start" && service.runtime && (state === "running" || state === "degraded")) {
      return failed("The app is already running. No request was sent.");
    }
    if (action === "restart" && !off) {
      await apply(service, "stop");
      try {
        await apply(await reviewed(node, ctx, false), "start");
      } catch {
        return failed("Dokploy accepted the stop. The start is unconfirmed and the app may be offline. Check it before retrying.");
      }
    } else {
      await apply(service, action === "stop" ? "stop" : "start");
    }
    const operation = action === "restart" && off ? "start" : action;
    return { ok: true, text: `Dokploy accepted the ${operation} request. Use check_app to verify the runtime state.` };
  }),

  deploy_again: checked(async ({ app }, ctx) => {
    const service = await reviewed(target(app, ctx), ctx, true);
    if (isServiceTransitioning(service.status, service.runtime, service)) return failed("Wait for the current deployment to finish.");
    await apply(service, "deploy");
    return { ok: true, text: "Dokploy accepted the deployment. Use check_app to verify the result." };
  }),

  roll_back: checked(async ({ app }, ctx) => {
    const image = await previousImage(app, ctx);
    if ("text" in image) return image;
    if (ctx.expectedStamp !== undefined && ctx.expectedStamp !== image.stamp) conflict();
    ctx.signal.throwIfAborted();
    await rollbackToDeployment(image.snapshot);
    return { ok: true, text: "Dokploy accepted the image rollback. Database changes stay in place. Use check_app to verify the result." };
  }),

  delete_app: checked(async ({ app }, ctx) => {
    const service = await fresh(target(app, ctx), ctx);
    await apply(service, "remove");
    return { ok: true, text: "Dokploy accepted the deletion. Refresh the app list to verify removal." };
  }),

  make_project: checked(async ({ name }, ctx) => {
    const wanted = typeof name === "string" ? name.trim() : "";
    if (wanted.length > 60 || !/[\p{L}\p{N}]/u.test(wanted) || /[\p{Cc}\p{Cf}<>"\x60$\\/]/u.test(wanted) ||
        containsSwitchyardCredential(wanted) || ctx.redact(wanted) !== wanted) return failed("Choose a valid, public project name.");
    const { projects } = await selectedProject(ctx);
    if (projects.some(project => project.name.trim().toLowerCase() === wanted.toLowerCase() || project.projectId === wanted)) {
      return failed("A project with that name or ID already exists.");
    }
    await createProject(wanted);
    return { ok: true, text: "Dokploy accepted the project creation. Refresh the project list to open it. This chat stays in its original project." };
  }),

  delete_project: checked(async ({ project }, ctx) => {
    if (!canAdministerWorkspace(ctx.role)) forbidden();
    if (project !== ctx.projectName && project !== ctx.projectId) return failed("Choose the currently selected project.");
    const { projects, selected } = await selectedProject(ctx);
    if (project !== ctx.projectId && projects.some(p => p.projectId !== ctx.projectId && (p.name === project || p.projectId === project))) {
      return failed("That name is ambiguous. Use the selected project ID.");
    }
    // The chat may show one environment and omit resources like libSQL.
    // Review the full inventory and let the dashboard recheck it under its
    // normal project retirement fence. Never pass a nonempty inventory.
    const full = await getProjectSettings(ctx.projectId);
    if (!full.canDelete || full.projectId !== ctx.projectId || full.name !== ctx.projectName) forbidden();
    const environments = new Set(full.environments.map(env => env.environmentId));
    if (environments.size !== full.environments.length || environments.size !== selected.environments.length ||
        selected.environments.some(env => !environments.has(env.environmentId))) conflict();
    if (ctx.snapshot.services.length || projectResources(full).length) {
      return failed("This project still has services. No deletion was requested.");
    }
    ctx.signal.throwIfAborted();
    await deleteProjectSettings(ctx.projectId, full.name, ctx.projectId, false, projectInventoryKey(full));
    return { ok: true, text: "Dokploy accepted deletion of the empty project. Refresh the project list to verify removal." };
  }),
};
