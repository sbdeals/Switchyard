import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { SESSION_COOKIE } from "@/lib/session";
import { claimWebhook } from "./replay";
import { MAX_UTTERANCE_LENGTH, MAX_UTTERANCES } from "./types";
import { isWave } from "./voice";

export interface InboundCall {
  provider: "twilio" | "sip";
  callSid: string;
  from: string;
  utterance: string;
  utterances?: string[];
  missed: boolean;
  audio?: Uint8Array;
}

interface SignedEvent {
  call: InboundCall;
  utterances?: unknown;
  timestamp: string;
  nonce: string;
}

const NUMBER = /^\+[1-9]\d{6,14}$/;
const MAX_AUDIO = 512 * 1024;

function signed(algorithm: "sha1" | "sha256", key: string | undefined, data: string, signature: string | null) {
  if (!key?.trim() || !signature) return false;
  // Compare canonical base64 bytes directly. Buffer's base64 decoder would
  // otherwise silently skip malformed characters or accept truncated padding.
  const expected = createHmac(algorithm, key).update(data).digest("base64");
  const actual = Buffer.from(signature);
  return actual.length === expected.length && timingSafeEqual(actual, Buffer.from(expected));
}

function parseJSON(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// A relay validates the provider callback, gathers the intake and adds signed
// freshness fields. Twilio's default initial voice form lacks a timestamp and
// nonce. Keep the relay form narrow to avoid ambiguous concatenated signatures.
const TWILIO_FIELDS = new Set([
  "CallSid", "CallStatus", "From", "Nonce", "SpeechResult", "Timestamp", "Utterances",
]);

function twilioCall(headers: Headers, body: string): SignedEvent | null {
  const url = process.env.SWITCHYARD_TWILIO_WEBHOOK_URL;
  if (!url || !URL.canParse(url)) return null;
  const endpoint = new URL(url);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password ||
      endpoint.pathname !== "/api/call-agent/webhook" || endpoint.search || endpoint.hash) return null;

  const params = new URLSearchParams(body);
  if (params.size > TWILIO_FIELDS.size) return null;
  const names = [...params.keys()];
  if (names.length !== new Set(names).size || names.some(name => !TWILIO_FIELDS.has(name))) return null;
  const canonical = url + names.sort().map(name => name + params.get(name)).join("");
  if (!signed("sha1", process.env.SWITCHYARD_TWILIO_AUTH_TOKEN, canonical, headers.get("x-twilio-signature"))) return null;

  const callSid = params.get("CallSid") ?? "";
  const status = params.get("CallStatus") ?? "";
  const from = params.get("From") ?? "";
  const nonce = params.get("Nonce") ?? "";
  const utterance = params.get("SpeechResult") ?? "";
  const history = params.get("Utterances");
  // Reserve delimiters between variable-length values so a valid signature
  // cannot authenticate another interpretation of the same canonical string.
  if (!/^CA[a-fA-F0-9]{32}$/.test(callSid) || nonce.includes("SpeechResult") ||
      /Timestamp\d{10}/.test(utterance) || /Timestamp\d{10}/.test(history ?? "") ||
      (from && from !== "anonymous" && !NUMBER.test(from)) ||
      (status && !/^(queued|ringing|in-progress|completed|busy|failed|no-answer|canceled)$/.test(status))) return null;
  const missed = ["busy", "failed", "no-answer", "canceled"].includes(status);
  return {
    call: { provider: "twilio", callSid, from, utterance, missed },
    utterances: history === null ? undefined : parseJSON(history),
    timestamp: params.get("Timestamp") ?? "",
    nonce,
  };
}

function sipCall(headers: Headers, body: string): SignedEvent | null {
  const timestamp = headers.get("x-sip-timestamp") ?? "";
  const nonce = headers.get("x-sip-nonce") ?? "";
  if (!signed("sha256", process.env.SWITCHYARD_SIP_SECRET, `${timestamp}.${nonce}.${body}`, headers.get("x-sip-signature"))) return null;
  const payload = parseJSON(body);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const { callSid, from = "", utterance = "", missed = false, audio, utterances } = payload as Record<string, unknown>;
  if (typeof callSid !== "string" || !/^[a-zA-Z0-9._:@-]{1,128}$/.test(callSid) ||
      typeof from !== "string" || from.length > 128 || typeof utterance !== "string" ||
      typeof missed !== "boolean") return null;
  const call: InboundCall = { provider: "sip", callSid, from, utterance, missed };
  if (audio !== undefined) {
    if (typeof audio !== "string" || utterance) return null;
    const bytes = Buffer.from(audio, "base64");
    if (bytes.length > MAX_AUDIO || bytes.toString("base64") !== audio || !isWave(bytes)) return null;
    call.audio = bytes;
  }
  return { call, utterances, timestamp, nonce };
}

/** Only a server relay should submit an intake. Gate absent signatures and
 * browser requests before reading a potentially large audio payload. */
function webhookAdapter(request: Request) {
  const url = new URL(request.url);
  const headers = request.headers;
  if (request.method !== "POST" || url.pathname !== "/api/call-agent/webhook" || url.search ||
      headers.has("origin") || headers.has("sec-fetch-site") || headers.has("next-action") ||
      headers.get("cookie")?.split(";").some(part => part.trim().startsWith(SESSION_COOKIE + "="))) return null;
  // Reject mixed credentials and merged Content-Type headers. One envelope
  // must describe a single provider with one unambiguous body format.
  if (headers.has("x-twilio-signature") === headers.has("x-sip-signature") ||
      headers.get("content-type")?.includes(",")) return null;
  const type = headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (type === "application/x-www-form-urlencoded" && headers.has("x-twilio-signature")) {
    return { limit: 128 * 1024, parse: twilioCall };
  }
  if (type === "application/json" && headers.has("x-sip-signature")) {
    return { limit: 768 * 1024, parse: sipCall };
  }
  return null;
}

/** Verify a single signed intake before fetching configuration or running inference. */
export async function verifyWebhook(
  request: Request,
  readBody: (request: Request, maxBytes: number) => Promise<string>,
): Promise<InboundCall | null> {
  const adapter = webhookAdapter(request);
  if (!adapter) return null;
  const body = await readBody(request, adapter.limit);
  const event = adapter.parse(request.headers, body);
  if (!event) return null;
  const { call, utterances, timestamp, nonce } = event;
  if (call.utterance.length > MAX_UTTERANCE_LENGTH || call.utterance.includes("\0")) return null;
  if (utterances !== undefined) {
    if (!Array.isArray(utterances) || !utterances.length ||
        utterances.length + (call.utterance || call.audio ? 1 : 0) > MAX_UTTERANCES ||
        utterances.some(text => typeof text !== "string" || !text.trim() || text.includes("\0") ||
          text.length > MAX_UTTERANCE_LENGTH)) return null;
    call.utterances = utterances.map(text => text.trim());
  }
  const sid = call.provider === "twilio" ? call.callSid.toLowerCase() : call.callSid;
  return await claimWebhook(call.provider, timestamp, nonce, sid) ? call : null;
}

function escapeXML(text: string): string {
  return text.replace(/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, "")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

export function webhookResponse(
  call: InboundCall,
  reply: string,
  audio?: Uint8Array,
  transfer?: string,
  voicemail = false,
): Response {
  const number = transfer && NUMBER.test(transfer) ? transfer : undefined;
  const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
  if (call.provider === "sip") {
    return Response.json({
      reply,
      audio: audio && Buffer.from(audio).toString("base64"),
      transfer: number,
      voicemail,
    }, { headers });
  }
  const action = number ? `<Dial>${number}</Dial>` : voicemail ? '<Record maxLength="120"/>' : "";
  return new Response(`<Response><Say>${escapeXML(reply)}</Say>${action}</Response>`, {
    headers: { ...headers, "Content-Type": "application/xml; charset=utf-8" },
  });
}
