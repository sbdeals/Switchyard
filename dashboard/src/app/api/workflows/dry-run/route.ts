import { json } from "@/lib/platform/api";
import { dryRun } from "@/lib/workflows";
import { manage, readOptions } from "../management";

export const runtime = "nodejs";

export async function POST(request: Request) {
  return manage(request, async () => {
    const { workflow, payload } = await readOptions(request, ["workflow", "payload"]);
    return json(await dryRun(workflow, payload));
  });
}
