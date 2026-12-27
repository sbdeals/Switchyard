import { blueprintRoute } from "@/lib/blueprint-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return blueprintRoute(request, "generate");
}
