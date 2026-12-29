import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("../assistant/runtime", () => ({ refreshTools: vi.fn() }));
vi.mock("../core/live", () => ({ subscribe: vi.fn() }));
vi.mock("../dokploy", () => ({}));
vi.mock("../docker-tasks", () => ({}));
vi.mock("./machine", () => ({}));
vi.mock("./remove", () => ({}));
const boxes = vi.hoisted(() => ({
  ownContainer: async () => null,
  ensureImage: vi.fn(async () => {}),
  removeBox: vi.fn<(name: string) => Promise<void>>(async () => {}),
  ensureBox: vi.fn(async () => {}),
  runInBox: vi.fn(async () => ({ out: '{"done":{}}', err: "" })),
}));
vi.mock("../containers", () => boxes);

import { runProgram } from "./install";
import { startKits } from "./start";

const papers = "switchyard-kit-papers";

beforeEach(() => {
  vi.stubGlobal("__switchyardKitBoxes", new Map());
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("leaves the Paperless setup helper running when the owner wakes the assistant mid-install", async () => {
  boxes.runInBox.mockImplementationOnce(async () => {
    boxes.removeBox.mockClear();
    startKits();
    expect(boxes.removeBox).not.toHaveBeenCalledWith(papers);
    expect(boxes.removeBox).toHaveBeenCalledWith("switchyard-kit-lights");
    return { out: '{"done":{}}', err: "" };
  });
  await runProgram("papers", [], {});
  expect(boxes.removeBox.mock.calls.filter(([name]) => name === papers)).toHaveLength(1);
});

it("waits for startup to finish removing the previous process's helper before creating its replacement", async () => {
  const cleanup = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  boxes.removeBox.mockImplementation(async (name) => { if (name === papers) await cleanup.promise; });
  boxes.ensureImage.mockImplementationOnce(async () => ready.resolve());
  startKits();
  const work = runProgram("papers", [], {});
  await ready.promise;
  await setImmediate();
  const startedEarly = boxes.ensureBox.mock.calls.length;
  cleanup.resolve();
  await work;
  expect(startedEarly).toBe(0);
  expect(boxes.ensureBox).toHaveBeenCalledTimes(1);
  expect(boxes.removeBox.mock.calls.filter(([name]) => name === papers)).toHaveLength(2);
});

it("lets the next setup try again after a failed cleanup", async () => {
  boxes.removeBox.mockRejectedValueOnce(new Error("Docker is offline"));
  await expect(runProgram("lights", [], {})).rejects.toThrow("Docker is offline");
  expect(boxes.ensureBox).not.toHaveBeenCalled();
  await runProgram("lights", [], {});
  expect(boxes.ensureBox).toHaveBeenCalledTimes(1);
});
