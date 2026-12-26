import { simulate } from "@/lib/call-agent/simulator";
import { createCall, getAgent, listCalls } from "@/lib/call-agent/store";
import { parseSimulation } from "@/lib/call-agent/validation";
import { json, notFound, readJson, validId, withAccess } from "../http";

export const runtime = "nodejs";

export function GET(request: Request) {
  return withAccess(request, "read", async ({ scope, canEdit }) => {
    const records = await listCalls(scope);
    // Leave transcripts out of routine board polling. Opening a call rechecks access.
    const calls = records.map(record => ({ ...record, transcript: undefined }));
    return json({ calls, canEdit });
  });
}

export function POST(request: Request) {
  return withAccess(request, "edit", async ({ scope }) => {
    const input = parseSimulation(await readJson(request));
    if (!input.utterances.length) return json({ error: "Add a caller message before saving." }, 400);
    const { id: agentId, name: agentName } = input.agent;
    if (agentId && (!validId(agentId) || !await getAgent(scope, agentId))) return notFound();
    // A simulation may use unsaved edits. Always recompute the transcript,
    // routing decision and fields, and never trust a client-supplied source.
    const call = await createCall(scope, {
      ...simulate(input), agentId, agentName, source: "simulator",
    }, input.agent.fields);
    return json({ call }, 201);
  });
}
