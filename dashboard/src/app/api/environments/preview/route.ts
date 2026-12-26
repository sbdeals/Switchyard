import { z } from "zod";
import { OTHER_PAGE_MESSAGE } from "@/lib/action-call";
import { apiSessionFailure, authorizationFailure } from "@/lib/api-auth";
import { roleForSession, verifySessionForRequest, withVerifiedSession } from "@/lib/dokploy";
import { previewSelection } from "@/lib/environment-duplicate-server";
import { tearDownPreview } from "@/lib/environment-preview-server";
import { json, readJson } from "@/lib/platform/api";
import { deleteProjectEnvironment } from "@/lib/project-settings-server";
import { isDashboardMutation } from "@/lib/request-origin";

export const runtime = "nodejs";

const id = z.string().regex(/^[\w-]{1,128}$/);
const target = z.object({
  projectId: id,
  environmentId: id,
  name: z.string().min(1).max(128),
  createdAt: z.iso.datetime(),
  serviceIds: z.array(id).max(500),
}).strict();

export async function DELETE(request: Request) {
  if (!isDashboardMutation(request, { requireMatchingOrigin: true })) {
    return json({ error: OTHER_PAGE_MESSAGE, code: "forbidden" }, 403);
  }
  const parsed = target.safeParse(await readJson(request).catch(() => null));
  if (!parsed.success) return json({ error: "Invalid preview selection." }, 400);
  const { projectId, environmentId, name, createdAt, serviceIds } = parsed.data;
  let principal: Awaited<ReturnType<typeof verifySessionForRequest>>;
  let organizationId: string | undefined;
  try {
    principal = await verifySessionForRequest(request);
    const projects = principal.tree.filter((p) => p.projectId === projectId);
    const project = projects.length === 1 ? projects[0] : undefined;
    const matches = principal.tree.flatMap((p) => p.environments).filter((e) => e.environmentId === environmentId);
    const env = matches.length === 1 && project?.environments.includes(matches[0]) ? matches[0] : undefined;
    if (!project || !env || env.isDefault || env.name !== name || name.trim().toLowerCase() === "production" ||
        (env.projectId !== undefined && env.projectId !== projectId) || !previewSelection(env, serviceIds)) {
      return json({ error: "Preview unavailable. Refresh Projects.", code: "forbidden" }, 403);
    }
    const role = await roleForSession(principal);
    if (role !== "owner" && role !== "admin") {
      return json({ error: "Only owners and admins can tear down previews.", code: "forbidden" }, 403);
    }
    organizationId = project.organizationId;
  } catch (error) {
    return authorizationFailure(error);
  }
  try {
    await withVerifiedSession(principal, () => tearDownPreview(
      { projectId, organizationId, environmentId }, createdAt,
      (services) => deleteProjectEnvironment(environmentId, serviceIds, { projectId, organizationId, name, services }),
    ));
    return json({ ok: true });
  } catch (error) {
    return apiSessionFailure(error) ?? json({
      error: "Could not finish teardown. Refresh Projects and review any remaining services. Use Delete environment if the inventory changed.",
    }, 409);
  }
}
