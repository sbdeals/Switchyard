import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeDb } from "@/agent/lib/core/db";
import { changeSettings, getSettings } from "@/agent/lib/core/settings";
import { putSecret, takeSecret } from "@/agent/lib/core/vault";
import { assistantInfo } from "@/agent/lib/assistant/info";
import { GET, PATCH, POST } from "./route";

const mocks = vi.hoisted(() => ({
  owner: vi.fn(), google: vi.fn(), openai: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/agent/lib/core/owner", () => ({ ownerOrRefusal: mocks.owner }));
vi.mock("@/agent/lib/voice/gemini-live", () => ({ geminiLive: mocks.google }));
vi.mock("@/agent/lib/voice/openai-live", () => ({ openaiLive: mocks.openai }));
const req = (body?: object) => new Request("http://localhost/api/agent/voice/live", body && { method: "POST", body: JSON.stringify(body) });
const key = "fixture-for-a-voice-test";
const setup = { provider: "google", key, consent: true };

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_DB", ":memory:");
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "only-for-this-test");
  mocks.owner.mockResolvedValue({ role: "owner", name: "Ada" });
  mocks.google.mockResolvedValue({ token: "temporary" });
  mocks.openai.mockResolvedValue({ sdp: "answer" });
});
afterEach(() => { closeDb(); vi.unstubAllEnvs(); vi.resetAllMocks(); });

it("gates settings, credentials and paid sessions on the owner check", async () => {
  mocks.owner.mockResolvedValue(new Response(null, { status: 403 }));
  for (const handle of [GET, PATCH, POST]) expect((await handle(req(setup))).status).toBe(403);
  expect(takeSecret("voice.google")).toBeNull();
  expect(mocks.google).not.toHaveBeenCalled();
});

it("requires an explicit selection and consent, including for a local WebSocket", async () => {
  expect((await (await GET(req())).json()).provider).toBe("agent");
  for (const provider of ["unknown", "constructor", "amphion", "openai", "google"]) {
    expect((await PATCH(req({ provider }))).status).toBe(400);
  }
  expect((await PATCH(req({ provider: "amphion", consent: true }))).status).toBe(200);
  expect((await POST(req({ provider: "amphion" }))).status).toBe(400);
  expect((await PATCH(req({ ...setup, key: "sk-test-wrong-provider" }))).status).toBe(400);
  expect(takeSecret("voice.google")).toBeNull();
});

it("stores only a voice key, preserves the selected brain and never exposes the key", async () => {
  changeSettings("brain", { id: "chatgpt" });
  expect((await PATCH(req(setup))).status).toBe(200);
  expect(takeSecret("voice.google")).toBe(key);
  expect(getSettings("brain").id).toBe("chatgpt");
  const info = await GET(req());
  expect(info.headers.get("cache-control")).toBe("no-store");
  expect(await info.text()).not.toContain(key);
  expect((await POST(req({ provider: "google" }))).status).toBe(409);
  changeSettings("voice", { on: true });
  expect(assistantInfo({ label: "Local", local: true }).privacy.private).toBe(false);
  expect((await POST(req({ provider: "openai", sdp: "offer" }))).status).toBe(409);
  expect(mocks.openai).not.toHaveBeenCalled();
  expect(await (await POST(req({ provider: "google" }))).json()).toEqual({ token: "temporary" });
  expect(mocks.google).toHaveBeenCalledExactlyOnceWith(key, expect.any(AbortSignal));
  await PATCH(req({ provider: "google", forget: true }));
  expect(getSettings("voice").provider).toBe("agent");
  expect(takeSecret("voice.google")).toBeNull();
});

it("will not use plan credentials or bypass private mode and budgets", async () => {
  putSecret("brain.chatgpt", key);
  const body = { provider: "openai", consent: true };
  expect((await PATCH(req(body))).status).toBe(400);
  putSecret("brain.openai", key);
  changeSettings("voice", { on: true });
  expect((await PATCH(req(body))).status).toBe(200);
  for (const limits of [{ private: true }, { private: false, monthlyLimit: 10 }]) {
    changeSettings("brain", limits);
    expect((await PATCH(req(body))).status).toBe(409);
    expect((await POST(req({ provider: "openai", sdp: "offer" }))).status).toBe(409);
  }
  expect(mocks.openai).not.toHaveBeenCalled();
});

it("discards a session that arrived after a provider change", async () => {
  changeSettings("voice", { on: true });
  await PATCH(req(setup));
  mocks.google.mockImplementationOnce(async () => {
    changeSettings("voice", { provider: "agent" });
    return { token: "stale" };
  });
  const response = await POST(req({ provider: "google" }));
  expect(response.status).toBe(409);
  expect(await response.text()).not.toContain("stale");
});
