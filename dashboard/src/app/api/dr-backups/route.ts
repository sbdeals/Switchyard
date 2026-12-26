import { getRecovery } from "@/lib/dr-backups";
import { recoveryParams, recoveryRoute } from "./recovery-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return recoveryRoute(request, (scope) => {
    const params = recoveryParams(request, ["query", "action", "outcome"]);
    return getRecovery(scope, Object.fromEntries(params));
  });
}
