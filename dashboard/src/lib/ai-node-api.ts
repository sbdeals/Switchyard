import "server-only";
import { canEditWorkspace } from "./workspace-access";
import { OTHER_PAGE_MESSAGE } from "./action-call";
import { authorizationFailure } from "./api-auth";
import { roleForSession, verifySessionForRequest, withVerifiedSession } from "./dokploy";
import { isDashboardMutation } from "./request-origin";
import { secureDashboardRequest } from "./device-transport";
import { AiNodeError, type AiRecord } from "./ai-node-store";
import type { AiNode, AiScope } from "./ai-node";

export type AiContext = { params: Promise<{ id: string }> };
interface Access {
  scope: AiScope;
  services: Map<string, "application" | "compose">;
}

export function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function aiInput(request: Request): Promise<Record<string, unknown>> {
  const reader = request.body?.getReader();
  if (reader) {
    const chunks: Buffer[] = [];
    let length = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 16_384) {
        await reader.cancel();
        throw new AiNodeError("Request too large.", 413);
      }
      chunks.push(Buffer.from(value));
    }
    let input;
    try { input = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { /* Parser errors can include submitted secrets. */ }
    if (input && typeof input === "object" && !Array.isArray(input)) {
      if (typeof input.apiKey === "string" && !secureDashboardRequest(request)) {
        throw new AiNodeError("Use HTTPS or a loopback dashboard to save a provider key.", 403);
      }
      return input;
    }
  }
  throw new AiNodeError("Expected a JSON object.");
}

export function findAiNode(records: AiRecord[], id: string): AiRecord {
  const record = records.find((item) => item.node.id === id);
  if (!record) throw new AiNodeError("AI node not found in this environment.", 404);
  return record;
}

// Dokploy can hide individual services from a project member.
export function visibleAiNode({ node }: AiRecord, access: Access): AiNode {
  return { ...node, connectedServiceIds: node.connectedServiceIds.filter((id) => access.services.has(id)) };
}

export async function aiRequest(
  request: Request, mode: "list" | "read" | "write",
  handle: (access: Access[], canEdit: boolean) => Promise<Response>,
): Promise<Response> {
  if (mode === "write" && !isDashboardMutation(request, { requireMatchingOrigin: true })) {
    return json({ error: OTHER_PAGE_MESSAGE, code: "forbidden" }, 403);
  }
  try {
    const verified = await verifySessionForRequest(request);
    const role = await roleForSession(verified);
    const canEdit = canEditWorkspace(role);
    if (!canEdit && (mode === "write" || (role !== "member" && role !== "viewer"))) {
      return json({ error: "Access denied.", code: "forbidden" }, 403);
    }
    const query = new URL(request.url).searchParams;
    const projectId = query.get("projectId");
    const environmentId = query.get("environmentId");
    const all = mode === "list" && projectId === null && environmentId === null;
    if (!all && (!projectId || !environmentId || query.getAll("projectId").length !== 1 ||
        query.getAll("environmentId").length !== 1)) {
      throw new AiNodeError("Choose one project and environment.");
    }
    const access: Access[] = [];
    const projects = new Set<string>();
    const environments = new Set<string>();
    for (const project of verified.tree) {
      if (typeof project.projectId !== "string" || !project.projectId.trim() || projects.has(project.projectId)) {
        throw new AiNodeError("Invalid or ambiguous workspace.", 403);
      }
      projects.add(project.projectId);
      for (const env of project.environments) {
        if (typeof env.environmentId !== "string" || !env.environmentId.trim() || environments.has(env.environmentId) ||
            (env.projectId !== undefined && env.projectId !== project.projectId)) {
          throw new AiNodeError("Invalid or ambiguous environment.", 403);
        }
        environments.add(env.environmentId);
        if (!all && (project.projectId !== projectId || env.environmentId !== environmentId)) continue;
        const services: Access["services"] = new Map();
        function add(id: string, type: "application" | "compose") {
          if (typeof id !== "string" || !id.trim() || services.has(id)) {
            throw new AiNodeError("Invalid or ambiguous service.", 403);
          }
          services.set(id, type);
        }
        for (const app of env.applications ?? []) add(app.applicationId, "application");
        for (const compose of env.compose ?? []) add(compose.composeId, "compose");
        access.push({ scope: { projectId: project.projectId, environmentId: env.environmentId }, services });
      }
    }
    if (!all && access.length !== 1) {
      return json({ error: "Unknown project or environment.", code: "forbidden" }, 403);
    }
    return await withVerifiedSession(verified, () => handle(access, canEdit));
  } catch (error) {
    if (error instanceof AiNodeError) return json({ error: error.message }, error.status);
    return authorizationFailure(error);
  }
}
