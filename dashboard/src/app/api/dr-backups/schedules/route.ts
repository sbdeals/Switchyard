import { removeSchedule, saveSchedule } from "@/lib/dr-backups";
import { recoveryMutation, recoveryParams, recoveryRoute } from "../recovery-route";

export const runtime = "nodejs";

export function POST(request: Request) {
  return recoveryMutation(request, saveSchedule);
}

export function DELETE(request: Request) {
  return recoveryRoute(request, async (scope) => {
    const params = recoveryParams(request, ["id"]);
    await removeSchedule(scope, params.get("id"));
    return { deleted: true };
  });
}
