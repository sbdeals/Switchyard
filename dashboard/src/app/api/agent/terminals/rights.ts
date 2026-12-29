import { requireAppAccess } from "@/agent/lib/api-auth";
import { ownerOrRefusal } from "@/agent/lib/core/owner";

/** The assistant's computer is for owners. A terminal grants the same
 * privileges as the dashboard's exec endpoint, including shell access. */
export async function refusalFor(request: Request, app: string | null): Promise<Response | null> {
  const right = app === null ? await ownerOrRefusal(request) : await requireAppAccess(request, app, { requireEditor: true });
  return right instanceof Response ? right : null;
}
