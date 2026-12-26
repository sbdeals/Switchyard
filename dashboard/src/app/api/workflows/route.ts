import { json, readJson } from "@/lib/platform/api";
import { listWorkflows, saveWorkflow } from "@/lib/workflows";
import { manage } from "./management";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return manage(request, async (scope) => json({ scope, workflows: await listWorkflows(scope) }));
}

export async function POST(request: Request) {
  return manage(request, async (scope) => json(await saveWorkflow(scope, await readJson(request)), 201));
}
