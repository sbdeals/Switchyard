import { unstable_rethrow } from "next/navigation";
import { apiSessionFailure } from "@/lib/api-auth";
import { json } from "@/lib/platform/api";
import { rollbackApplication } from "@/lib/rollback-server";
import { serviceMutation } from "../access";

export const runtime = "nodejs";

export async function POST(request: Request) {
  return serviceMutation(request, async (body, principal) => {
    try {
      const result = await rollbackApplication(principal.tree, body);
      if (result.ok) return json(result);
      const status = result.code === "invalid" ? 400 : result.code === "forbidden" ? 403
        : result.code === "no_snapshot" ? 422 : 409;
      return json(result, status);
    } catch (error) {
      const denied = apiSessionFailure(error);
      if (denied) return denied;
      unstable_rethrow(error);
      return json({
        error: "Dokploy did not confirm the rollback. Check deployment history and registry access before retrying.",
        code: "unavailable",
      }, 503);
    }
  });
}
