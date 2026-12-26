import { probeVoiceStack } from "@/lib/call-agent/voice";
import { json, withAccess } from "../http";

export const runtime = "nodejs";

// No caller-provided URL. Probe only the server's pinned local voice services.
export function POST(request: Request) {
  return withAccess(request, "edit", async () => json(await probeVoiceStack()));
}
