import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const dokploy = vi.hoisted(() => ({ needsMs: 0, asked: 0 }));
vi.mock("../dokploy", () => ({
  withSystemSession: (work: () => unknown) => work(),
  loadWorkspace: async () => {
    dokploy.asked++;
    await new Promise((resolve) => setTimeout(resolve, dokploy.needsMs));
    return { services: [], projects: [] };
  },
}));

import { forgetWorkspace, systemWorkspace } from "./workspace";

const answered = async (ms: number, ...looks: Promise<unknown>[]) => { await vi.advanceTimersByTimeAsync(ms); await Promise.all(looks); };

beforeEach(() => { vi.useFakeTimers(); forgetWorkspace(); Object.assign(dokploy, { needsMs: 0, asked: 0 }); });
afterEach(() => { vi.useRealTimers(); });

it.each([1_000, 10_000])("asks Dokploy once for calls in quick succession, when it needs %i ms for its answer", async (needsMs) => {
  dokploy.needsMs = needsMs;
  const looks = [systemWorkspace()];
  await vi.advanceTimersByTimeAsync(needsMs / 2);
  looks.push(systemWorkspace());
  await answered(needsMs / 2);
  looks.push(systemWorkspace());
  expect(dokploy.asked).toBe(1);

  await answered(3_000, ...looks);
  await answered(needsMs, systemWorkspace());
  expect(dokploy.asked).toBe(2);
});

it("never answers with what it began to read before a change", async () => {
  dokploy.needsMs = 1_000;
  const looks = [systemWorkspace(), systemWorkspace({ maxAgeMs: 0 })];
  forgetWorkspace();
  await answered(1_000, ...looks, systemWorkspace());
  expect(dokploy.asked).toBe(3);
});
