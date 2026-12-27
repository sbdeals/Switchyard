import { json, platformRoute, readJson } from "@/lib/platform/api";
import { listSites, saveSiteAccess } from "@/lib/site-publisher/directory-server";
import { PublisherError } from "@/lib/site-publisher/validation";
import { canAdministerWorkspace } from "@/lib/workspace-access";

export const runtime = "nodejs";

async function directoryResponse(load: () => Promise<unknown>) {
  try {
    return json(await load());
  } catch (error) {
    if (error instanceof PublisherError) return json({ error: error.message }, error.status);
    throw error;
  }
}

export function GET(request: Request) {
  return platformRoute(request, "site-directory", ({ role }, organizationId) => directoryResponse(async () => {
    const canManage = canAdministerWorkspace(role);
    return { canManage, projects: await listSites(organizationId, canManage) };
  }));
}

export function POST(request: Request) {
  return platformRoute(request, "manage", async (_, organizationId) => {
    const update = await readJson(request);
    return directoryResponse(() => saveSiteAccess(organizationId, update));
  });
}
