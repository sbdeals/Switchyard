import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { geminiLive } from "./gemini-live";

vi.mock("server-only", () => ({}));
vi.mock("../core/owner", () => ({}));

const key = "permanent-google-credential";
const token = "auth_tokens/one-use";
const post = vi.fn<typeof fetch>();
const create = (signal = new AbortController().signal) => geminiLive(key, signal);
beforeEach(() => { vi.stubGlobal("fetch", post.mockReset()); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("Gemini Live token", () => {
  it("requires a stored key before contacting Google", async () => {
    await expect(geminiLive(" ", new AbortController().signal)).rejects.toMatchObject({ name: "Refusal", status: 409 });
    expect(post).not.toHaveBeenCalled();
  });

  it("locks one audio-only call to Gemini Live, with a minute to connect and no tools", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    post.mockResolvedValue(Response.json({ name: token, debug: key }));
    await expect(create()).resolves.toEqual({ token, model: "models/gemini-live-1" });
    const [url, init] = post.mock.calls[0];
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/auth_tokens");
    expect(init).toMatchObject({ method: "POST", cache: "no-store", redirect: "error", headers: { "x-goog-api-key": key } });
    expect(init?.body).not.toContain(key);
    expect(JSON.parse(String(init?.body))).toEqual({
      uses: 1,
      newSessionExpireTime: new Date(now + 60_000).toISOString(),
      expireTime: new Date(now + 1_800_000).toISOString(),
      bidiGenerateContentSetup: {
        model: "models/gemini-live-1",
        generationConfig: { responseModalities: ["AUDIO"] },
        systemInstruction: { parts: [{ text: expect.stringContaining("no access") }] },
      },
    });
  });

  it.each([400, 401, 403, 429, 502])("keeps the provider's %i details private and never retries", async (status) => {
    post.mockResolvedValue(new Response(key, { status }));
    await expect(create()).rejects.toMatchObject({
      name: "Refusal", status: status === 429 ? 429 : 502, message: expect.not.stringContaining(key),
    });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("bounds response bytes and never forwards invalid tokens, keys or network errors", async () => {
    post.mockRejectedValueOnce(new Error(key))
      .mockResolvedValueOnce(new Response("bad " + key))
      .mockResolvedValueOnce(Response.json({ name: key }))
      .mockResolvedValueOnce(Response.json({ name: "auth_tokens/" + key }))
      .mockResolvedValueOnce(Response.json({ name: token + "x".repeat(32_768) }));
    for (let i = 0; i < 5; i++) {
      await expect(create()).rejects.toMatchObject({ name: "Refusal", status: 502, message: expect.not.stringContaining(key) });
    }
  });

  it("cancels both before and during provisioning, and rejects a late token", async () => {
    const stop = new AbortController();
    await expect(create(AbortSignal.abort())).rejects.toMatchObject({ status: 499 });
    expect(post).not.toHaveBeenCalled();
    post.mockImplementation(async () => {
      stop.abort();
      return Response.json({ name: token });
    });
    await expect(create(stop.signal)).rejects.toMatchObject({ name: "Refusal", status: 499 });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });
});
