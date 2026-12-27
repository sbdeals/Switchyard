import "server-only";
import { createHash } from "node:crypto";
import { unstable_rethrow } from "next/navigation";
import { environmentAppPort } from "../../app-port";
import { newestDeployment } from "../../deployment-commit";
import {
  createApplication, createDomain, deployUpload, ensureAutoDomain, generateHostFor,
  request, requireServiceOwnership, saveAppBuildType,
} from "../../dokploy";
import { validId } from "../../site-publisher/validation";
import { AgentError, conflict, forbidden } from "../errors";
import { settings, target } from "./add";
import type { ToolContext, ToolHandlers, ToolInput, ToolResult } from "./contract";
import { publicationSource } from "./publish-source";

type Scope = ReturnType<typeof target>;
interface ApplicationDetail {
  applicationId: string;
  environmentId: string;
  projectId?: string;
  environment?: { environmentId?: string; projectId?: string; project?: { projectId?: string } };
  name: string;
  sourceType?: string;
  buildType?: string;
  publishDirectory?: string;
  applicationStatus?: string;
  domains?: { domainId: string; host: string }[];
  ports?: unknown[];
  deployments?: { deploymentId: string; createdAt: string; status: string }[];
}

function invalid(message: string): never { throw new AgentError(400, message); }

async function inspect(id: string, name: string, scope: Scope, ctx: ToolContext, hidden: boolean) {
  ctx.signal.throwIfAborted();
  if (!validId(id) || Object.hasOwn(Object.prototype, id)) forbidden();
  await requireServiceOwnership("application", id, scope);
  const row = await request<ApplicationDetail>(`application.one?applicationId=${encodeURIComponent(id)}`, { signal: ctx.signal });
  if (row?.applicationId !== id || row.environmentId !== scope.environmentId || row.name !== name ||
      (row.environment?.environmentId !== undefined && row.environment.environmentId !== scope.environmentId) ||
      [row, row.environment, row.environment?.project].some(obj => obj?.projectId !== undefined && obj.projectId !== scope.projectId)) forbidden();
  const latest = newestDeployment(row.deployments ?? []);
  if (latest?.status === "running" || latest?.status === "queued" || (row.applicationStatus === "running" &&
      !(latest && ["done", "error", "cancelled", "canceled"].includes(latest.status)))) {
    throw new AgentError(409, "Wait for the current deployment to finish.");
  }
  if (hidden && (!Array.isArray(row.domains) || !Array.isArray(row.ports) || row.domains.length || row.ports.length)) {
    invalid("Private publishing requires an app without public addresses or published ports. Choose a new name or review Networking.");
  }
  ctx.signal.throwIfAborted();
  return row;
}

async function prepare(tool: string, input: ToolInput, ctx: ToolContext) {
  const scope = target(ctx, input.project);
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (name.length > 60 || !/[\p{L}\p{N}]/u.test(name) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>"\x60$\\/]/u.test(name)) {
    invalid("Choose a short application name.");
  }
  if (input.private !== undefined && typeof input.private !== "boolean") invalid("Choose whether to create a public address.");
  const hidden = input.private === true;
  const variables = settings(input.variables);
  const matches = ctx.snapshot.services.filter(s => s.environmentId === scope.environmentId &&
    [s.name, s.serviceId, s.appName].some(label => label.toLowerCase() === name.toLowerCase()));
  const [existing] = matches;
  if (matches.length > 1 || (existing && (existing.kind !== "application" || existing.name !== name ||
      existing.sourceType !== "drop"))) {
    invalid("That name is in use. Choose a new name or the exact name of an uploaded application.");
  }
  const source = await publicationSource(tool, input, ctx);
  const current = existing && await inspect(existing.serviceId, name, scope, ctx, hidden);
  if (current && (current.sourceType !== "drop" || !current.buildType ||
      (current.buildType === "static") !== (source.build.buildType === "static"))) {
    invalid("The existing source or builder is incompatible. Choose another name to keep this app unchanged.");
  }
  // Bind the precise bytes, destination and exposure before making any changes.
  const stamp = createHash("sha256").update(JSON.stringify([
    tool, scope, name, hidden, source.stamp, source.build, variables.env,
    current?.applicationId, current?.buildType, current?.publishDirectory, current?.domains, current?.ports,
  ])).digest("hex");
  return { scope, name, hidden, variables, source, current, stamp };
}

export async function publicationStamp(tool: string, input: ToolInput, ctx: ToolContext): Promise<string> {
  try { return (await prepare(tool, input, ctx)).stamp; }
  catch (error) {
    rethrowAccessError(error, ctx);
    throw new AgentError(409, "Could not verify the publication target. Refresh the workspace.");
  }
}

function rethrowAccessError(error: unknown, ctx: ToolContext) {
  unstable_rethrow(error);
  ctx.signal.throwIfAborted();
  if (error instanceof AgentError) throw error;
  if (error && typeof error === "object" && "status" in error && (error.status === 401 || error.status === 403)) forbidden();
}

async function publish(tool: string, input: ToolInput, ctx: ToolContext): Promise<ToolResult> {
  let progress = "Could not verify the publication target.";
  try {
    const { scope, name, hidden, variables, source, current, stamp } = await prepare(tool, input, ctx);
    if (ctx.expectedStamp !== stamp) conflict();
    ctx.signal.throwIfAborted();
    progress = "Could not confirm application creation.";
    const id = current?.applicationId ?? await createApplication(name, scope.environmentId);
    if (!current) {
      if (ctx.snapshot.services.some(s => s.serviceId === id)) forbidden();
      await inspect(id, name, scope, ctx, hidden);
      progress = "Created the application. Setup is incomplete.";
      await request("application.update", { method: "POST", body: { applicationId: id, sourceType: "drop" }, signal: ctx.signal });
      await requireServiceOwnership("application", id, scope);
      ctx.signal.throwIfAborted();
      await saveAppBuildType(id, source.build);
    }
    progress = "Application settings may have changed. The upload has not started.";
    ctx.signal.throwIfAborted();
    await variables.apply("application", id, scope);
    const isStatic = source.build.buildType === "static";
    const port = isStatic ? 80 : environmentAppPort(variables.env) ?? source.port ?? 3000;
    let host: string | undefined;
    if (!current && !hidden) {
      await requireServiceOwnership("application", id, scope);
      ctx.signal.throwIfAborted();
      const generated = await ensureAutoDomain(id, port);
      if (generated) host = generated.host;
      else {
        const local = await generateHostFor(name);
        await requireServiceOwnership("application", id, scope);
        ctx.signal.throwIfAborted();
        await createDomain(id, { ...local, port });
        host = local.host;
      }
    }
    progress = "Upload status is uncertain. Check deployments before retrying.";
    // Dokploy's upload endpoint queues exactly one deployment. Existing apps
    // retain their chosen builder, domain bindings and managed PORT.
    await deployUpload(id, source.zip, scope, {
      buildType: current?.buildType ?? source.build.buildType, private: hidden, port: current ? undefined : port, signal: ctx.signal,
    });
    const route = host ? ` Host ${ctx.redact(host)}.` : current ? " Existing addresses unchanged." : " No public address added.";
    const omitted = source.omitted ? ` Skipped ${source.omitted} excluded files or directories.` : "";
    const count = `${source.count} ${source.count === 1 ? "file" : "files"}`;
    return { ok: true, text: `Deployment queued for ${ctx.redact(name)} (${ctx.redact(id)}), ${count}.${route}${omitted} Use check_app to verify readiness.` };
  } catch (error) {
    rethrowAccessError(error, ctx);
    // Upstream errors can echo submitted source, credentials and host paths.
    return { ok: false, text: progress };
  }
}

export const publishTools: ToolHandlers = {
  publish_page: (input, ctx) => publish("publish_page", input, ctx),
  publish_folder: (input, ctx) => publish("publish_folder", input, ctx),
  deploy_folder: (input, ctx) => publish("deploy_folder", input, ctx),
};
