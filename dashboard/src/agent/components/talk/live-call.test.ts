import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "@/agent/components/shell/api";
import { LiveSession, type LiveCall } from "./live-call";

vi.mock("@/agent/components/shell/api", () => ({ api: vi.fn(), problemText: (e: Error) => e.message }));
const ready = { on: true, provider: "openai", keys: { openai: "voice" } };

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(api).mockResolvedValue(ready);
});
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

it("starts only once, can mute, ignores superseded callbacks and stops on privacy changes", async () => {
  const calls: LiveCall[] = [];
  const mute = vi.fn();
  const session = new LiveSession(async (_provider, call) => {
    calls.push(call);
    call.onMute(mute);
    call.show({ state: "listening" });
  });
  await Promise.all([session.begin("openai"), session.begin("openai")]);
  expect(calls).toHaveLength(1);
  session.toggleMute();
  expect(mute).toHaveBeenCalledWith(true);
  session.stop();
  expect(calls[0].signal.aborted).toBe(true);
  await session.begin("openai");
  calls[0].show({ state: "speaking" });
  calls[0].fail("stale");
  calls[0].level(1);
  expect(session.look()).toMatchObject({ state: "listening", muted: false, problem: "" });
  expect(session.level()).toBe(0);
  vi.mocked(api).mockResolvedValue({ ...ready, private: true });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(calls[1].signal.aborted).toBe(true);
  expect(session.look()).toMatchObject({ state: "off", handsFree: false });
  expect(vi.getTimerCount()).toBe(0);
});

it("a stale selection or revoked provider never captures the microphone", async () => {
  const start = vi.fn();
  const session = new LiveSession(start);
  await session.begin("google");
  expect(session.look().problem).toContain("settings");
  expect(start).not.toHaveBeenCalled();
});

it("does not retry or switch providers when startup fails", async () => {
  const start = vi.fn().mockRejectedValue(new Error("Connection lost"));
  const session = new LiveSession(start);
  await session.begin("openai");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(session.look()).toMatchObject({ state: "off", problem: "Connection lost" });
  expect(start).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});
