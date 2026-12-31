import { afterEach, describe, expect, it, vi } from "vitest";
import { noticeSessionExpired } from "@/agent/lib/session-expiry";
import { voiceCall } from "./voice-call";

vi.mock("@/agent/lib/session-expiry", () => ({ noticeSessionExpired: vi.fn() }));
afterEach(() => vi.unstubAllGlobals());

describe("local voice requests", () => {
  it.each([
    ["hear", "Speech recognition failed.", "Click the microphone"],
    ["say", "Speech synthesis failed.", "Read aloud"],
  ] as const)("names the failed operation and how to recover from %s", async (what, failure, recovery) => {
    const send = vi.fn()
      .mockRejectedValueOnce(new TypeError("private connection details"))
      .mockResolvedValueOnce(new Response("<html>Bad gateway</html>", { status: 502 }))
      .mockResolvedValueOnce(Response.json({ error: failure }, { status: 503 }));
    vi.stubGlobal("fetch", send);
    for (let i = 0; i < 3; i++) {
      const error = await voiceCall(what, null, new AbortController().signal).catch((error: Error) => error);
      expect(error).toBeInstanceOf(Error);
      const { message } = error as Error;
      expect(message.split(failure)).toHaveLength(2);
      expect(message).toContain(recovery);
      expect(message).not.toMatch(/private|html/);
    }
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("keeps a more specific server explanation and handles session expiration", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ error: "Voice is switched off." }, { status: 409 }))
      .mockResolvedValueOnce(new Response(null, { status: 401 })));
    const signal = new AbortController().signal;
    await expect(voiceCall("hear", null, signal)).rejects.toThrow("Voice is switched off.");
    await expect(voiceCall("say", null, signal)).rejects.toThrow("Sign in again.");
    expect(noticeSessionExpired).toHaveBeenCalledOnce();
  });

  it("distinguishes an intentional interruption from a recognition timeout", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("cancelled")));
    const stop = AbortSignal.abort();
    await expect(voiceCall("say", null, stop)).rejects.toBe(stop.reason);
    const timeout = AbortSignal.abort(new DOMException("expired", "TimeoutError"));
    await expect(voiceCall("hear", null, timeout)).rejects.toThrow("Speech recognition failed.");
  });
});
