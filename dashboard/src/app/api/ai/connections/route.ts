import { discover, resolveChoice, testConnection } from "@/lib/ai-connections/runtime";
import { ConnectionError, connect, parseModel, remove, select, view } from "@/lib/ai-connections/store";
import { CONTEXT_ID } from "@/lib/context-graph/project";
import { containsSwitchyardCredential } from "@/lib/credential-pattern";
import { secureDashboardRequest } from "@/lib/device-transport";
import { json, platformRoute, readJson } from "@/lib/platform/api";

export const runtime = "nodejs";

function invalid(): never {
  throw new ConnectionError("Check the connection settings.");
}

async function connections(request: Request) {
  return platformRoute(request, "manage", async (_, org, { userId, tree }) => {
    const projectIds = new Set<string>();
    if (!CONTEXT_ID.test(org) || tree.some(({ projectId, name }) => {
      if (typeof projectId !== "string" || !CONTEXT_ID.test(projectId) || projectIds.has(projectId) ||
        typeof name !== "string") return true;
      projectIds.add(projectId);
      return false;
    })) return json({ error: "Cannot verify this workspace." }, 403);
    try {
      if (new URL(request.url).search) invalid();
      if (request.method === "GET" || request.method === "HEAD") return json(await view(org, tree));
      if (!secureDashboardRequest(request)) {
        return json({ error: "Use HTTPS or a loopback dashboard to manage AI.", code: "insecure_origin" }, 403);
      }
      const body = await readJson(request);
      if (!body || typeof body !== "object" || Array.isArray(body) || containsSwitchyardCredential(JSON.stringify(body))) invalid();
      const input = body as Record<string, unknown>;
      const { action, id, projectId } = input;
      function only(...keys: string[]) {
        if (Object.keys(input).some(key => key !== "action" && !keys.includes(key))) invalid();
      }
      if (projectId !== undefined && (typeof projectId !== "string" || !projectIds.has(projectId))) {
        throw new ConnectionError("Choose a project in this workspace.", 403);
      }
      switch (action) {
        case "discover":
          only("projectId");
          return json({ ...await view(org, tree), ...await discover(org, userId, projectId) });
        case "connect":
          only("name", "kind", "url", "model", "key");
          return json(await connect(org, parseModel(input)), 201);
        case "select":
          only("id", "projectId");
          await select(org, projectId, id === null ? null : await resolveChoice(org, userId, id, projectId));
          return json({ ok: true });
        case "remove":
          only("id");
          if (typeof id !== "string") invalid();
          await remove(org, id);
          return json({ ok: true });
        case "test":
          only("id", "projectId");
          return json(await testConnection(org, userId, id, projectId, request.signal));
        default: invalid();
      }
    } catch (error) {
      if (error instanceof ConnectionError) return json({ error: error.message }, error.status);
      throw error;
    }
  });
}

export const GET = connections;
export const POST = connections;
