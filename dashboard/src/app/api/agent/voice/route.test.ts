import { beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/agent/lib/core/owner", () => ({ ownerOrRefusal: async () => ({ email: "ada@example.test", name: "Ada", role: "owner" }) }));
const box = vi.hoisted(() => ({ canSpeak: vi.fn(() => true), switchVoiceOff: vi.fn(async () => {}), switchVoiceOn: vi.fn(), voiceInfo: () => ({ on: false }) }));
vi.mock("@/agent/lib/voice/box", () => box);
import { listActivity } from "@/agent/lib/core/activity";
import { run } from "@/agent/lib/core/db";
import { jobEnd, startJob, stopJob } from "@/agent/lib/core/jobs";
import { POST } from "./route";

const post = (body: unknown) => POST(new Request("http://switchyard.test/api/agent/voice", { method: "POST", body: JSON.stringify(body) }));
const told = () => listActivity({ limit: 9 }).map(({ title, result, error }) => [title, result, error]);
/** As the real one: a job that ends when the voice is there, or can't be. */
let ends: { ready: () => void; fail: (why: string) => void };
let job: string;
beforeEach(() => {
  run("DELETE FROM activity");
  box.switchVoiceOn.mockReset().mockImplementation(() => {
    const work = new Promise<string>((resolve, reject) => { ends = { ready: () => resolve("It listens."), fail: (why) => reject(new Error(why)) }; });
    const started = startJob({ kind: "voice", subject: null, title: "Getting the voice ready" } as never, () => work);
    job = started.id;
    return started;
  });
});

it("writes that voice is on only once it is, and only once", async () => {
  await post({ on: true });
  // Another click while it is being fetched.
  await post({ on: true });
  expect([told(), box.switchVoiceOn.mock.calls.length]).toEqual([[], 1]);
  ends.ready();
  await jobEnd(job);
  await vi.waitFor(() => expect(told()).toEqual([["Switched voice on", "done", null]]));
  await post({ on: false });
  expect(told()[0]).toEqual(["Switched voice off", "done", null]);
});

it("writes why it couldn't be switched on", async () => {
  await post({ on: true });
  ends.fail("There is no room for it.");
  await jobEnd(job);
  await vi.waitFor(() => expect(told()).toEqual([["Couldn't switch voice on", "failed", expect.any(String)]]));
});

it("records a deliberate stop without reporting a setup failure", async () => {
  await post({ on: true });
  stopJob(job);
  ends.fail("Interrupted.");
  await jobEnd(job);
  await vi.waitFor(() => expect(told()).toEqual([["Stopped voice setup", "done", null]]));
});

it("takes only what there is", async () => {
  box.canSpeak.mockReturnValueOnce(false);
  const answers = [await post({ speak: "loudly" }), await post({ speak: "always" }), await post({ voice: "Nobody" })];
  expect(await Promise.all(answers.map(async (one) => [one.status, (await one.json()).error]))).toEqual([
    [400, "It reads all answers out loud, only those to what you said, or none."],
    [400, "The processor of this computer is too old to speak."],
    [400, "There is no voice with this name."],
  ]);
});
