import { dryRunRestore } from "@/lib/dr-backups";
import { recoveryMutation } from "../recovery-route";

export const runtime = "nodejs";

export function POST(request: Request) {
  return recoveryMutation(request, dryRunRestore);
}
