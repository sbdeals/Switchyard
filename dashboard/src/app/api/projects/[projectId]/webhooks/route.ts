import { agentApi, body, checkedScope, json } from "@/lib/agent-runtime/api";
import { forbidden } from "@/lib/agent-runtime/errors";
import { hasSystemCredentials, roleForSession } from "@/lib/dokploy";
import {
  deleteProjectWebhook, listProjectWebhooks, saveProjectWebhook, testProjectWebhook,
} from "@/lib/project-webhooks";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ projectId: string }> };
const fields = ["url", "secret", "headers", "events", "enabled"];

async function manage(request: Request, context: Context) {
  return agentApi(request, async (principal, { id }) => {
    const { projectId } = checkedScope(principal, await context.params);
    // Event subscriptions cover every service, including resources hidden from members.
    const role = await roleForSession(principal);
    if (role !== "owner" && role !== "admin") forbidden();
    const organizationId = principal.tree.find(p => p.projectId === projectId)?.organizationId;
    const scope = { projectId, organizationId };
    if (request.method === "GET" || request.method === "HEAD") {
      return json({
        webhooks: await listProjectWebhooks(scope), deployObserverAvailable: hasSystemCredentials(),
        persistent: Boolean(process.env.SWITCHYARD_STORE_URL),
      });
    }
    if (request.method === "POST" && id === undefined) {
      return json({ webhooks: await saveProjectWebhook(scope, await body(request, fields)) }, 201);
    }
    if (!id) return json({ error: "Choose a saved webhook." }, 400);
    if (request.method === "DELETE") return json({ webhooks: await deleteProjectWebhook(scope, id) });
    if (request.method === "PATCH") {
      return json({ webhooks: await saveProjectWebhook(scope, await body(request, fields), id) });
    }
    if ((await body(request, ["action"])).action !== "test") {
      return json({ error: "Choose the test action." }, 400);
    }
    return json(await testProjectWebhook(scope, id));
  }, request.method === "GET" || request.method === "HEAD" ? [] : ["id"]);
}

export { manage as GET, manage as POST, manage as PATCH, manage as DELETE };
