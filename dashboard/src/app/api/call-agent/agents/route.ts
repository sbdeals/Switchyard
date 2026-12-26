import { createAgent, listAgents } from "@/lib/call-agent/store";
import { parseAgent } from "@/lib/call-agent/validation";
import { json, readJson, withAccess } from "../http";

export const runtime = "nodejs";

export function GET(request: Request) {
  return withAccess(request, "read", async ({ scope, canEdit }) =>
    json({ agents: await listAgents(scope), canEdit }));
}

export function POST(request: Request) {
  return withAccess(request, "edit", async ({ scope }) => {
    const agent = parseAgent(await readJson(request));
    return json({ agent: await createAgent(scope, { ...agent, id: "" }) }, 201);
  });
}
