import { applyOpsAction, getOpsCenter, OpsAccessError, OpsInputError } from "@/lib/ops-center";
import { json, platformRoute, readJson } from "@/lib/platform/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  // The overview includes service health, alert details and the playbook audit.
  return platformRoute(request, "manage", async ({ scope }) => json(await getOpsCenter(scope)));
}

export async function POST(request: Request) {
  return platformRoute(request, "manage", async ({ scope }) => {
    const action = await readJson(request);
    try {
      return json(await applyOpsAction(scope, action));
    } catch (error) {
      if (error instanceof OpsAccessError) {
        return json({ error: "Access denied.", code: "forbidden" }, 403);
      }
      if (error instanceof OpsInputError) return json({ error: error.message }, 400);
      throw error;
    }
  });
}
