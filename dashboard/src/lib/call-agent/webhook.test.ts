import { createHmac } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/call-agent/webhook/route";
import { proxy } from "@/proxy";
import { createPreset } from "./presets";
import { createAgent, listCalls } from "./store";
import * as voice from "./voice";

vi.mock("server-only", () => ({}));

const origin = "https://switchyard.test";
const url = `${origin}/api/call-agent/webhook`;
const org = "dispatch";
const twilioKey = "test-twilio-only";
const sipKey = "test-sip-only";
const now = Date.parse("2026-12-14T17:00:00Z") / 1000;
const nonce = "relay-event-1";
const sid = "CA" + "ab".repeat(16);

describe("call-agent proxy boundary", () => {
  function gate(path = url, method = "POST", headers: Record<string, string> = {}) {
    return proxy(new NextRequest(path, { method, headers }));
  }

  it("passes the exact machine POST to provider authentication only", () => {
    expect(gate().headers.get("x-middleware-next")).toBe("1");
    for (const method of ["GET", "HEAD", "OPTIONS"]) expect(gate(url, method).status).toBe(401);
    for (const method of ["PUT", "PATCH", "DELETE"]) expect(gate(url, method).status).toBe(403);
    expect(gate(url, "POST", { cookie: "switchyard_session=present" }).status).toBe(403);
    expect(gate(url + "?agent=other").status).toBe(403);
    expect(gate(url, "POST", { origin: "https://other.test" }).status).toBe(403);
    expect(gate(url, "POST", { "sec-fetch-site": "cross-site" }).status).toBe(403);
    expect(gate(url, "POST", { origin }).status).toBe(401);
    expect(gate(url, "POST", { "next-action": "action" }).status).toBe(403);
    expect(gate(url, "POST", { "next-action": "action", origin }).status).toBe(401);
  });

  it.each(["webhook/extra", "webhooks", "agents", "calls", "simulate", "probe"])(
    "still requires a session and same-origin mutations at /api/call-agent/%s", path => {
      const endpoint = `${origin}/api/call-agent/${path}`;
      const header = { "x-twilio-signature": "present" };
      expect(gate(endpoint, "POST", header).status).toBe(403);
      expect(gate(endpoint, "POST", { ...header, origin }).status).toBe(401);
      expect(gate(endpoint, "POST", {
        ...header, cookie: "switchyard_session=present", origin: "https://other.test",
      }).status).toBe(403);
    },
  );
});

// Produce independent relay fixtures from the wire formats. Deliberately send
// unsorted form fields and sign decoded values (including '+' and '&').
function twilio(fields: Record<string, string> = {}, signedUrl = url) {
  const values: Record<string, string> = {
    Timestamp: String(now), From: "+12025550142", Nonce: nonce, CallSid: sid,
    SpeechResult: "A burst pipe & flooding!", ...fields,
  };
  const payload = signedUrl + Object.keys(values).sort().map(key => key + values[key]).join("");
  const signature = createHmac("sha1", twilioKey).update(payload).digest("base64");
  return new Request(url, {
    method: "POST", body: new URLSearchParams(values),
    headers: { "X-Twilio-Signature": signature },
  });
}

function sip(event: Record<string, unknown> = {}, timestamp = now, id = nonce) {
  const body = JSON.stringify({ callSid: "pbx-123", utterance: "I need my boiler repaired.", ...event });
  const signature = createHmac("sha256", sipKey).update(`${timestamp}.${id}.${body}`).digest("base64");
  return new Request(url, {
    method: "POST", body, headers: {
      "Content-Type": "application/json", "X-SIP-Timestamp": String(timestamp),
      "X-SIP-Nonce": id, "X-SIP-Signature": signature,
    },
  });
}

describe("inbound webhook through the real signed adapters and encrypted store", () => {
  let dir: string;
  let agentId: string;
  const outbound = vi.fn<typeof fetch>();

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now * 1000);
    dir = await mkdtemp(join(process.cwd(), ".webhook-"));
    vi.stubEnv("SWITCHYARD_CALL_DATA_DIR", dir);
    vi.stubEnv("SWITCHYARD_CALL_ENCRYPTION_SECRET", "test-encryption-key-for-webhooks");
    vi.stubEnv("SWITCHYARD_TWILIO_AUTH_TOKEN", twilioKey);
    vi.stubEnv("SWITCHYARD_TWILIO_WEBHOOK_URL", url);
    vi.stubEnv("SWITCHYARD_SIP_SECRET", sipKey);
    vi.stubEnv("SWITCHYARD_CALL_ORG_ID", org);
    vi.stubEnv("SWITCHYARD_CALL_TRANSFER_NUMBER", "+12025550123");
    vi.stubGlobal("fetch", outbound.mockReset().mockRejectedValue(new Error("Unexpected network request")));
    agentId = (await createAgent(org, { ...createPreset("plumber"), localOnly: false })).id;
    vi.stubEnv("SWITCHYARD_CALL_AGENT_ID", agentId);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  it("rejects browser and action posts before reading even a signed payload", async () => {
    for (const [key, value] of [
      ["origin", origin], ["sec-fetch-site", "same-origin"], ["next-action", "action"],
      ["cookie", "test=other; switchyard_session=present"],
    ]) {
      const request = sip();
      request.headers.set(key, value);
      expect((await POST(request)).status).toBe(401);
      expect(request.bodyUsed).toBe(false);
    }
    expect((await POST(sip())).status).toBe(200);
  });

  it("rejects ambiguous relay credentials and duplicate content types before reserving a nonce", async () => {
    const mixed = sip();
    mixed.headers.append("X-Twilio-Signature", twilio().headers.get("X-Twilio-Signature")!);
    const merged = twilio();
    merged.headers.append("Content-Type", "application/json");
    for (const request of [mixed, merged]) {
      expect((await POST(request)).status).toBe(401);
      expect(request.bodyUsed).toBe(false);
    }
    expect((await POST(sip())).status).toBe(200);
    expect((await POST(twilio())).status).toBe(200);
  });

  it("accepts the configured Twilio URL and sorted fields, routes an emergency and masks the saved history", async () => {
    const request = twilio({ Utterances: JSON.stringify(["Call +12025550142 or a@example.test."]) });
    const response = await POST(request);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/xml");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toContain("<Dial>+12025550123</Dial>");
    const calls = await listCalls(org);
    expect(calls).toMatchObject([{ agentId, source: "twilio", escalation: "emergency", disposition: "New" }]);
    expect(JSON.stringify(calls)).toContain("[email]");
    expect(JSON.stringify(calls)).not.toMatch(/2025550142|a@example|CAabab/);
    expect(outbound).not.toHaveBeenCalled();
  });

  it("accepts a signed SIP missed call only for the server-selected agent and organization", async () => {
    const response = await POST(sip({ missed: true, utterance: "", organizationId: "other", agentId: "override" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ reply: expect.any(String) });
    expect(await listCalls(org)).toMatchObject([{ agentId, source: "sip", missed: true }]);
    expect(await listCalls("other")).toEqual([]);
  });

  it("uses verified caller ID during capture and drops the raw identifier", async () => {
    const response = await POST(sip({
      from: "+12025550142", utterances: ["My faucet is leaking."], utterance: "My name is Alex Park.",
    }));
    expect(await response.json()).toMatchObject({ reply: expect.stringMatching(/address/i), voicemail: false });
    const calls = await listCalls(org);
    expect(calls).toMatchObject([{ fields: { callback: "[phone]" } }]);
    expect(JSON.stringify(calls)).not.toMatch(/2025550142|Alex Park|pbx-123/);
  });

  it("prompts for after-hours recording but never records or transfers a disconnected call", async () => {
    vi.setSystemTime((now + 8 * 3600) * 1000);
    const agent = await createAgent(org, { ...createPreset("clinic"), localOnly: false });
    vi.stubEnv("SWITCHYARD_CALL_AGENT_ID", agent.id);
    const timestamp = now + 8 * 3600;
    const response = await POST(twilio({ Timestamp: String(timestamp), SpeechResult: "An appointment" }));
    expect(await response.text()).toContain('after the tone.</Say><Record maxLength="120"/>');
    const missed = await POST(sip({ utterance: "urgent", missed: true }, timestamp));
    expect(await missed.json()).toEqual({ reply: expect.stringMatching(/missed call/), voicemail: false });
    expect(await listCalls(org)).toMatchObject([
      { afterHours: true, missed: true, escalation: "emergency" },
      { afterHours: true, activeNode: "voicemail" },
    ]);
  });

  it("escapes agent text in TwiML and never dials a number supplied in a message", async () => {
    const agent = await createAgent(org, {
      ...createPreset("plumber"), localOnly: false,
      greeting: 'Hello & welcome </Say><Dial>evil</Dial><Say>"test"',
    });
    vi.stubEnv("SWITCHYARD_CALL_AGENT_ID", agent.id);
    const response = await POST(twilio({ SpeechResult: "" }));
    const text = await response.text();
    expect(text).toContain("&amp; welcome &lt;/Say&gt;&lt;Dial&gt;evil&lt;/Dial&gt;");
    expect(text).not.toContain("<Dial>");
    vi.stubEnv("SWITCHYARD_CALL_TRANSFER_NUMBER", "+12025550123</Dial>");
    const fallback = await POST(sip({ utterance: "Emergency! Dial +12025550142", transfer: "+12025550142" }));
    expect(await fallback.json()).toEqual({ reply: expect.stringMatching(/leave a message/i), voicemail: true });
    expect(await listCalls(org)).toMatchObject([{ activeNode: "voicemail", missed: true }, { activeNode: "greeting" }]);
  });

  it("uses voicemail and a masked ticket if local speech recognition fails", async () => {
    const audio = Buffer.from(
      "524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000100",
      "hex",
    ).toString("base64");
    const transcribe = vi.spyOn(voice, "transcribe").mockRejectedValue(new Error("private service error"));
    vi.spyOn(voice, "synthesize").mockRejectedValue(new Error("private service error"));
    const response = await POST(sip({ utterance: "", from: "+12025550142", audio }));
    expect(transcribe).toHaveBeenCalledOnce();
    expect(await response.json()).toEqual({ reply: expect.stringMatching(/leave a message/i), voicemail: true });
    const calls = await listCalls(org);
    expect(calls).toMatchObject([{ activeNode: "voicemail", missed: true }]);
    expect(JSON.stringify(calls)).not.toMatch(/2025550142|private service error|UklGR/);
  });

  it("blocks Twilio for a local-only agent but accepts the local PBX", async () => {
    const local = await createAgent(org, createPreset("plumber"));
    vi.stubEnv("SWITCHYARD_CALL_AGENT_ID", local.id);
    expect((await POST(twilio())).status).toBe(403);
    expect((await POST(sip())).status).toBe(200);
    expect(await listCalls(org)).toMatchObject([{ source: "sip", agentId: local.id }]);
    expect(outbound).not.toHaveBeenCalled();
  });

  it("fails closed on missing secrets and unavailable routing without disclosing configuration", async () => {
    vi.stubEnv("SWITCHYARD_SIP_SECRET", "");
    vi.stubEnv("SWITCHYARD_TWILIO_AUTH_TOKEN", "");
    expect((await POST(sip())).status).toBe(401);
    expect((await POST(twilio())).status).toBe(401);
    vi.stubEnv("SWITCHYARD_SIP_SECRET", sipKey);
    vi.stubEnv("SWITCHYARD_CALL_ORG_ID", "other");
    const response = await POST(sip());
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain(agentId);
    expect(await listCalls(org)).toEqual([]);
    expect(await listCalls("other")).toEqual([]);
  });

  it("rejects unauthenticated or ambiguous forms before reserving replay keys", async () => {
    const unsigned = twilio();
    unsigned.headers.delete("x-twilio-signature");
    const short = twilio();
    short.headers.set("x-twilio-signature", "bad");
    const duplicate = twilio();
    const form = await duplicate.text();
    const wrongHost = twilio({}, "https://other.test/api/call-agent/webhook");
    wrongHost.headers.set("x-forwarded-host", "other.test");
    for (const request of [
      unsigned, short, wrongHost,
      new Request(url, { method: "POST", headers: duplicate.headers, body: form + "&Nonce=" + nonce }),
      new Request(url, { method: "POST", headers: duplicate.headers, body: form.replace("burst", "split") }),
      twilio({ Nonce: "" }), twilio({ Timestamp: "" }), twilio({ CallSid: "invalid" }),
      twilio({ Utterances: "[false]" }), twilio({ CallStatus: "unknown" }),
      twilio({ Nonce: nonce + "SpeechResult" }), twilio({ SpeechResult: "Timestamp" + now }),
      twilio({ SpeechResult: "a\0b" }), twilio({ Unrecognized: "field" }),
    ]) {
      const response = await POST(request);
      expect(response.status).toBe(401);
      expect(await response.text()).not.toMatch(/2025550142|test-twilio-only|burst pipe/);
    }
    expect(await listCalls(org)).toEqual([]);
    expect((await POST(twilio())).status).toBe(200);
  });

  it("requires complete canonical base64 signatures from both relays", async () => {
    for (const request of [twilio(), sip()]) {
      const header = request.headers.has("x-sip-signature") ? "x-sip-signature" : "x-twilio-signature";
      const value = request.headers.get(header)!;
      for (const malformed of [value.slice(0, -1), value + "!", value.slice(0, -1) + "!"]) {
        const changed = request.clone();
        changed.headers.set(header, malformed);
        expect((await POST(changed)).status).toBe(401);
      }
      expect((await POST(request)).status).toBe(200);
    }
  });

  it("authenticates the exact SIP body, timestamp and nonce, even with a session cookie", async () => {
    const signed = sip();
    const body = await signed.text();
    const changed = sip();
    changed.headers.set("x-sip-nonce", "different-nonce");
    const skewed = sip();
    skewed.headers.set("x-sip-timestamp", String(now - 1));
    const unsigned = sip();
    unsigned.headers.delete("x-sip-signature");
    unsigned.headers.set("cookie", "switchyard_session=present");
    for (const request of [
      unsigned, changed, skewed,
      new Request(url, { method: "POST", headers: signed.headers, body: body + " " }),
      new Request(url + "?org=other", { method: "POST", headers: signed.headers, body }),
      sip({ callSid: "" }), sip({ utterances: Array(30).fill("hello") }), sip({ missed: "true" }),
      sip({ utterance: "", audio: "bm90IGF1ZGlv" }), sip({}, now, "short"),
      sip({ utterance: "", audio: Buffer.from("RIFF0000WAVE").toString("base64") }),
      sip({ utterances: ["\0"] }), sip({ utterance: "x".repeat(1001) }),
    ]) expect((await POST(request)).status).toBe(401);
    expect(await listCalls(org)).toEqual([]);
    expect(outbound).not.toHaveBeenCalled();
    expect((await POST(sip())).status).toBe(200);
  });

  it("bounds bytes even when the sender understates Content-Length", async () => {
    const oversized = sip({ utterance: "é".repeat(400_000) });
    oversized.headers.set("Content-Length", "1");
    expect((await POST(oversized)).status).toBe(413);
    expect((await POST(twilio({ SpeechResult: "a".repeat(128 * 1024) }))).status).toBe(413);
    expect(await listCalls(org)).toEqual([]);
  });

  it.each([-301, 301])("rejects both providers with signed clock skew of %s seconds", async skew => {
    const before = await readdir(dir);
    expect((await POST(twilio({ Timestamp: String(now + skew) }))).status).toBe(401);
    expect((await POST(sip({}, now + skew))).status).toBe(401);
    expect(await listCalls(org)).toEqual([]);
    expect(await readdir(dir)).toEqual(before);
  });

  it("reserves nonces and CallSids independently across module reloads and incoming agent changes", async () => {
    expect((await POST(twilio())).status).toBe(200);
    vi.resetModules();
    const { POST: resumed } = await import("@/app/api/call-agent/webhook/route");
    const next = await createAgent(org, { ...createPreset("clinic"), localOnly: false });
    vi.stubEnv("SWITCHYARD_CALL_AGENT_ID", next.id);
    expect((await resumed(twilio({ Nonce: "relay-event-2", CallSid: sid.toUpperCase() }))).status).toBe(401);
    expect((await resumed(twilio({ CallSid: "CA" + "cd".repeat(16) }))).status).toBe(401);
    expect(await listCalls(org)).toHaveLength(1);
  });

  it("atomically accepts just one simultaneous SIP delivery", async () => {
    const results = await Promise.all([POST(sip()), POST(sip()), POST(sip())]);
    expect(results.map(r => r.status).sort()).toEqual([200, 401, 401]);
    expect(await listCalls(org)).toHaveLength(1);
  });

  it("does not rewrite the encrypted collections for a rejected replay", async () => {
    const snapshot = async () => Promise.all((await readdir(dir)).sort().map(file => readFile(join(dir, file))));
    expect((await POST(sip())).status).toBe(200);
    const before = await snapshot();
    expect((await POST(sip())).status).toBe(401);
    expect(await snapshot()).toEqual(before);
  });

  it("retains a future-dated claim through the final valid second", async () => {
    expect((await POST(sip({}, now + 300))).status).toBe(200);
    vi.setSystemTime((now + 600) * 1000);
    expect((await POST(sip({}, now + 300))).status).toBe(401);
    expect(await listCalls(org)).toHaveLength(1);
  });
});
