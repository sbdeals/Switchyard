import { redactCall } from "@/lib/call-agent/redact";
import { simulate } from "@/lib/call-agent/simulator";
import { parseSimulation } from "@/lib/call-agent/validation";
import { json, readJson, withAccess } from "../http";

export const runtime = "nodejs";

export function POST(request: Request) {
  return withAccess(request, "read", async () =>
    json(redactCall(simulate(parseSimulation(await readJson(request))))));
}
