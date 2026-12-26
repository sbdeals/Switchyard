import { agentApi, body, checkedScope, json } from "@/lib/agent-runtime/api";
import { forbidden } from "@/lib/agent-runtime/errors";
import { roleForSession } from "@/lib/dokploy";
import { canEditWorkspace } from "@/lib/workspace-access";
import { evaluateFeatureFlags, type FeatureFlag } from "@/lib/feature-flags";
import { projectFlags } from "@/lib/feature-flags-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ projectId: string }> };

async function handle(request: Request, context: Context) {
  const read = request.method === "GET" || request.method === "HEAD";
  const remove = request.method === "DELETE";
  const toggle = request.method === "PATCH";
  return agentApi(request, async (principal, { environmentId, subject, key }) => {
    const { projectId } = await context.params;
    checkedScope(principal, { projectId });
    if (environmentId !== undefined) checkedScope(principal, { projectId, environmentId });
    const role = await roleForSession(principal);
    const canEdit = canEditWorkspace(role);
    if (!canEdit && !(read && (role === "member" || role === "viewer"))) forbidden();
    if (subject !== undefined && (!subject.length || subject.length > 256 || /\p{Cc}/u.test(subject))) {
      return json({ error: "Provide a subject ID of 1 to 256 characters." }, 400);
    }
    const project = principal.tree.find(p => p.projectId === projectId)!;
    const scope = {
      projectId,
      organizationId: project.organizationId,
      environments: new Set(project.environments.map(env => env.environmentId)),
    };
    let flags: FeatureFlag[];
    if (read) flags = await projectFlags(scope);
    else if (remove) flags = await projectFlags(scope, { action: "delete", key: key ?? "" });
    else if (toggle) {
      const { enabled } = await body(request, ["enabled"]);
      if (typeof enabled !== "boolean") return json({ error: "Choose whether to enable the flag." }, 400);
      flags = await projectFlags(scope, { action: "toggle", key: key ?? "", enabled });
    } else {
      flags = await projectFlags(scope, {
        action: request.method === "POST" ? "create" : "replace",
        input: await body(request),
      });
    }
    return json({
      projectId, environmentId: environmentId ?? null, flags, canEdit,
      ...evaluateFeatureFlags(flags, { projectId, environmentId, subject }),
    }, request.method === "POST" ? 201 : 200);
  }, read ? ["environmentId", "subject"] : remove || toggle ? ["key"] : []);
}

export { handle as GET, handle as POST, handle as PUT, handle as PATCH, handle as DELETE };
