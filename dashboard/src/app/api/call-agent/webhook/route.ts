import { validScope } from "@/lib/call-agent/access";
import { isBusinessHours } from "@/lib/call-agent/flow";
import { simulate } from "@/lib/call-agent/simulator";
import { createCall, getAgent } from "@/lib/call-agent/store";
import { verifyWebhook, webhookResponse, type InboundCall } from "@/lib/call-agent/telephony";
import { MAX_UTTERANCE_LENGTH, type CallAgent } from "@/lib/call-agent/types";
import { generateReply, synthesize, transcribe } from "@/lib/call-agent/voice";
import { json, readBody, requestFailure, validId } from "../http";

export const runtime = "nodejs";

async function receive(scope: string, agent: CallAgent, event: InboundCall) {
  const afterHours = !isBusinessHours(agent.hours);
  const utterances = [...event.utterances ?? []];
  const last = event.audio
    ? await transcribe(event.audio).catch(() => "")
    : event.utterance;
  if (last.trim()) utterances.push(last.trim().slice(0, MAX_UTTERANCE_LENGTH));

  const result = simulate({ agent, utterances, afterHours }, event.from);
  const speechFailed = event.audio && !last.trim();
  result.missed ||= event.missed || !!speechFailed;

  // A model can phrase a question but never selects the destination or
  // overrides an escalation. Only the operator can supply a transfer number.
  const destination = process.env.SWITCHYARD_CALL_TRANSFER_NUMBER;
  const escalate = !event.missed && result.activeNode === "escalate";
  const transfer = escalate && destination && /^\+[1-9]\d{6,14}$/.test(destination)
    ? destination : undefined;
  const reply = result.transcript[result.transcript.length - 1];
  if (event.missed) {
    // A terminal status callback cannot start a transfer or take a message.
    reply.text = "This missed call has been flagged for follow-up.";
  } else if (!transfer && (escalate || speechFailed)) {
    result.missed = true;
    if (agent.escalation.voicemailFallback) {
      result.activeNode = "voicemail";
      reply.text = "We couldn't connect you. Please leave a message after the tone.";
    } else {
      reply.text = "We couldn't connect you. Your call has been flagged for follow-up.";
    }
  } else if (result.activeNode === "voicemail" && utterances.length) {
    // Prior intake messages are context for the relay, not a recording.
    reply.text = "We’re closed. Please leave a message after the tone.";
  } else if (event.audio && !result.missed && result.activeNode === "capture") {
    reply.text = await generateReply(agent.persona, reply.text).catch(() => reply.text);
  }

  // Use the exact persisted, masked reply both for synthesis and the relay.
  const saved = await createCall(scope, {
    ...result, agentId: agent.id, agentName: agent.name, source: event.provider,
  }, agent.fields);
  const text = saved.transcript[saved.transcript.length - 1].text;
  const audio = event.audio && !event.missed ? await synthesize(text).catch(() => undefined) : undefined;
  return webhookResponse(event, text, audio, transfer, !event.missed && result.activeNode === "voicemail");
}

// The relay submits one signed intake per call, optionally with prior turns.
// Routing is pinned server-side. No session, query, header or payload can
// select a tenant, override its saved flow or supply inference endpoints.
export async function POST(request: Request) {
  try {
    const event = await verifyWebhook(request, readBody);
    if (!event) return json({ error: "Invalid or expired webhook." }, 401);
    const scope = process.env.SWITCHYARD_CALL_ORG_ID;
    const id = process.env.SWITCHYARD_CALL_AGENT_ID;
    const agent = validScope(scope) && id && validId(id) ? await getAgent(scope, id) : null;
    if (!agent || !scope) return json({ error: "Call routing unavailable." }, 503);
    if (agent.localOnly && event.provider !== "sip") {
      return json({ error: "Local intake required." }, 403);
    }
    return await receive(scope, agent, event);
  } catch (error) {
    return requestFailure(error);
  }
}
