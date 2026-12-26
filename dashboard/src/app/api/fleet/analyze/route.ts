import { analyzeFleet } from "@/lib/fleet-mesh";
import { plannerPost } from "@/lib/planner-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return plannerPost(request, ["plan"], "Check the fleet nodes, routes and grants.", ({ plan }) => analyzeFleet(plan));
}
