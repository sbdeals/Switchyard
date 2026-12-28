import { afterEach, beforeEach, expect, it, vi } from "vitest";

let there: () => Promise<Response>;
const asked = vi.fn();
let reach: typeof import("./reach");
beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  vi.resetModules();
  asked.mockClear();
  vi.stubGlobal("fetch", (path: string) => { asked(path); return there(); });
  reach = await import("./reach");
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const yes = async () => Response.json({ ok: true });
const nobody = async () => { throw new TypeError("Failed to fetch"); };

it("says that Switchyard is away once it hasn't answered for a while, and that it is back", async () => {
  there = nobody;
  const heard = vi.fn();
  reach.subscribeReach(heard);
  reach.noAnswer();
  await vi.advanceTimersByTimeAsync(6_000);
  // Somebody updates it, or the line was cut for a moment.
  expect(reach.awaySince()).toBeNull();
  await vi.advanceTimersByTimeAsync(4_000);
  expect(reach.awaySince()).toBe(100_000);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(heard).toHaveBeenCalledTimes(1);
  // A router in front of it says that nobody is there.
  there = async () => new Response("Bad Gateway", { status: 502 });
  await vi.advanceTimersByTimeAsync(3_000);
  expect(reach.awaySince()).toBe(100_000);
  there = yes;
  await vi.advanceTimersByTimeAsync(3_000);
  expect(reach.awaySince()).toBeNull();
  expect(heard).toHaveBeenCalledTimes(2);
  // Nobody asks any more.
  asked.mockClear();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(asked).not.toHaveBeenCalled();
});

it("doesn't call it away when only one question failed, and asks once however many failed", async () => {
  there = yes;
  for (let i = 0; i < 5; i++) reach.noAnswer();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(asked.mock.calls).toEqual([["/api/health"]]);
  expect(reach.awaySince()).toBeNull();
  reach.noAnswer();
  await vi.advanceTimersByTimeAsync(0);
  expect(asked).toHaveBeenCalledTimes(2);
});

it("isn't fooled by a line on which nothing comes", async () => {
  there = () => new Promise(() => {});
  vi.stubGlobal("fetch", (_: string, { signal }: RequestInit) => new Promise((_resolve, reject) => signal!.addEventListener("abort", () => reject(signal!.reason as Error))));
  reach.noAnswer();
  await vi.advanceTimersByTimeAsync(14_000);
  expect(reach.awaySince()).toBe(100_000);
});
