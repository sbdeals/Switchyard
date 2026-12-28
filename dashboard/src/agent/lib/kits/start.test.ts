import { beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ removeBox: vi.fn(async () => {}), noticeRemoved: vi.fn(async () => {}) }));
vi.mock("../containers", () => ({ removeBox: mocks.removeBox }));
vi.mock("../dokploy", () => ({ withSystemSession: (work: () => unknown) => work() }));
vi.mock("./remove", () => ({ noticeRemoved: mocks.noticeRemoved }));

import { recordActivity } from "../core/activity";
import { currentActor } from "../core/actor";
import { closeDb } from "../core/db";
import { startKits } from "./start";
import { changeKit, changePart } from "./state";

const did = (action: string, id: string) => recordActivity({ actor: { kind: "owner", name: "Sam" }, action, title: "x", target: { kind: "service", id, name: "x" }, result: "done" });

beforeEach(() => { closeDb(); vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-secret"); });

it("clears up after a restart, and looks when somebody touched an app of a kit", async () => {
  vi.useFakeTimers();
  startKits();
  expect(mocks.removeBox.mock.calls.flat()).toEqual(["switchyard-kit-films", "switchyard-kit-lights", "switchyard-kit-papers", "switchyard-kit-look", "switchyard-kit-upload"]);
  changePart("papers", { where: "here", state: "ready", ids: {}, composeId: "c1", appName: "a", domain: { host: "a.localhost", https: false, certificateType: "none" }, folders: [], screens: null });
  changeKit("office", (kit) => { kit.projectId = "p1"; });
  did("compose.delete", "another");
  expect(mocks.noticeRemoved).not.toHaveBeenCalled();

  let finish = () => {};
  mocks.noticeRemoved.mockImplementationOnce(async () => { expect(currentActor()?.kind).toBe("system"); await new Promise<void>((resolve) => { finish = resolve; }); });
  did("compose.delete", "c1");
  did("project.remove", "p1");
  did("project.remove", "p1");
  // Never two at a time, and once more for what happened meanwhile.
  expect(mocks.noticeRemoved).toHaveBeenCalledTimes(1);
  finish();
  await vi.advanceTimersByTimeAsync(1);
  expect(mocks.noticeRemoved).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(mocks.noticeRemoved).toHaveBeenCalledTimes(3);
  vi.useRealTimers();
});
