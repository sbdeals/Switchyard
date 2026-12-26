import "server-only";
import { OTHER_PAGE_MESSAGE } from "./action-call";
import { authorizationFailure } from "./api-auth";
import { roleForSession, verifySessionForRequest } from "./dokploy";
import { isDashboardMutation } from "./request-origin";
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
    try {
      const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (input && typeof input === "object" && !Array.isArray(input)) return input;
    } catch { /* Parser errors can include submitted secrets. */ }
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

export function canEditAiNodes(role: unknown) {
  return role === "owner" || role === "admin" || role === "editor";
}

export async function aiRequest(
  request: Request, mode: "list" | "read" | "write",
  handle: (access: Access[], canEdit: boolean) => Promise<Response>,
): Promise<Response> {
  if (mode === "write" && !isDashboardMutation(request)) {
    return json({ error: OTHER_PAGE_MESSAGE, code: "forbidden" }, 403);
  }
  try {
    const { tree, session } = await verifySessionForRequest(request);
    const role = await roleForSession(session);
    const canEdit = canEditAiNodes(role);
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
    for (const project of tree) {
      if (!all && project.projectId !== projectId) continue;
      for (const env of project.environments) {
        if (!all && env.environmentId !== environmentId) continue;
        if (typeof project.projectId !== "string" || !project.projectId ||
            typeof env.environmentId !== "string" || !env.environmentId) throw new Error();
        const services: Access["services"] = new Map();
        for (const app of env.applications ?? []) services.set(app.applicationId, "application");
        for (const compose of env.compose ?? []) services.set(compose.composeId, "compose");
        access.push({ scope: { projectId: project.projectId, environmentId: env.environmentId }, services });
      }
    }
    if (!all && access.length !== 1) {
      return json({ error: "Unknown project or environment.", code: "forbidden" }, 403);
    }
    return await handle(access, canEdit);
  } catch (error) {
    if (error instanceof AiNodeError) return json({ error: error.message }, error.status);
    return authorizationFailure(error);
  }
}
