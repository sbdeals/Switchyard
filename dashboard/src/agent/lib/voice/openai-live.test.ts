import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openaiLive } from "./openai-live";

vi.mock("server-only", () => ({}));
vi.mock("../core/owner", () => ({}));

const key = "sk-test-project-key";
const offer = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";
const answer = offer + "a=setup:active\r\n";
const reply = (sdp: string) => Response.json({ session: { id: "private" }, transport: { type: "webrtc", sdp } }, { status: 201 });
const send = vi.fn<typeof fetch>();
const start = (sdp = offer, signal = new AbortController().signal) => openaiLive(key, sdp, signal);

beforeEach(() => { vi.stubGlobal("fetch", send.mockReset()); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("GPT-Live signaling", () => {
  it("creates one audio session with fixed permissions and returns only the answer", async () => {
    send.mockResolvedValue(reply(answer));
    await expect(start()).resolves.toEqual({ sdp: answer });
    expect(send).toHaveBeenCalledOnce();
    const [url, init] = send.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/live/sessions");
    expect(init).toMatchObject({
      method: "POST", cache: "no-store", redirect: "error",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      transport: { type: "webrtc", sdp: offer },
      session: {
        model: "gpt-live-1.2", store: false, instructions: expect.stringContaining("no access to Switchyard"),
        client: { data_channel: {
          allowed_client_events: ["session.close"],
          allowed_server_events: [{ type: "session.started" }, { type: "session.closed" }, { type: "error" }],
        } },
      },
    });
  });

  it("rejects malformed, oversize and video offers before any billable request", async () => {
    for (const sdp of ["", "bad", "v=0\r\n", offer + "m=video 9 UDP/TLS/RTP/SAVPF 97", offer + "\rm=video 9", offer + "é".repeat(33_000)]) {
      await expect(start(sdp)).rejects.toMatchObject({ name: "Refusal", status: 400 });
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("discards credentials in upstream errors, malformed answers and exception messages", async () => {
    for (const status of [401, 403, 429, 500]) {
      send.mockResolvedValueOnce(new Response(key, { status }));
      await expect(start()).rejects.toMatchObject({
        name: "Refusal", status: status === 429 ? 429 : 502, message: expect.not.stringContaining(key),
      });
    }
    send.mockRejectedValueOnce(new Error(key));
    for (const result of [null, new Response(key), reply(answer + key), reply("not SDP"), reply(answer + "m=video 9")]) {
      if (result) send.mockResolvedValueOnce(result);
      await expect(start()).rejects.toMatchObject({ name: "Refusal", status: 502, message: expect.not.stringContaining(key) });
    }
    expect(send).toHaveBeenCalledTimes(9);
  });

  it("cancels oversized replies without relying on Content-Length", async () => {
    const cancel = vi.fn();
    send.mockResolvedValue(new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(131_073)); }, cancel,
    })));
    await expect(start()).rejects.toMatchObject({ status: 502 });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("respects cancellation before and during setup, and the server deadline", async () => {
    await expect(start(offer, AbortSignal.abort())).rejects.toMatchObject({ status: 499 });
    expect(send).not.toHaveBeenCalled();
    const deadline = new AbortController(), stop = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    send.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new Error(key)), { once: true });
    }));
    const first = start(offer, stop.signal);
    stop.abort();
    await expect(first).rejects.toMatchObject({ status: 499 });
    const second = start();
    deadline.abort();
    await expect(second).rejects.toMatchObject({ status: 504 });
  });
});
