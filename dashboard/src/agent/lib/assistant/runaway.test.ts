import { beforeEach, expect, it, vi } from "vitest";
import type { Work } from "./programs";

vi.mock("server-only", () => ({}));
const box = vi.hoisted(() => ({ running: true, heard: [] as string[], ended: true, busy: null as string | null }));
vi.mock("../containers", () => ({ boxState: async () => (box.running ? { running: true } : null) }));
vi.mock("./programs", () => ({ atWork: async () => ["something"], endWork: async ({ id }: Work) => { box.heard.push(`end ${id}`); return box.ended; } }));
vi.mock("./coders", () => ({ sayWhy: (job: string, why: string) => { box.heard.push(`${job} hears: ${why}`); } }));
vi.mock("./engine", () => ({
  stopAnswer: async (id: string) => { box.heard.push(`stop ${id}`); },
  onlyBusy: () => box.busy,
  happened: async (id: string, { event, text }: { event: string; text: string }) => { box.heard.push(`${id} shows: ${event}`, `${id} is told: ${text}`); },
}));

import { startJob } from "../core/jobs";
import { createConversation, setEngineRef } from "./conversations";
import { atWork, inWorkspace, nameOf, stopRunaway } from "./runaway";

const work = (change: Partial<Work>): Work => ({ kind: "talk", id: "local-a", user: "10000", program: "dd", folder: "/opt/data/workspace/shop", written: 5e9, since: 0, file: null, ...change });
const words = { title: "Something was about to fill the disk", detail: (ended: boolean) => (ended ? "It had taken 5 GB." : "It goes on."), again: false };
beforeEach(() => { Object.assign(box, { running: true, heard: [], ended: true, busy: null }); });

it("asks nobody when that computer is asleep", async () => {
  expect(await atWork()).toEqual(["something"]);
  box.running = false;
  expect(await atWork()).toEqual([]);
});

it("ends what the assistant began, together with its answer, and says so in that conversation", async () => {
  const { id } = createConversation({ title: "A shop", source: "chat" });
  setEngineRef(id, "local-a");
  expect(nameOf(work({}))).toBeNull();
  expect(await stopRunaway(work({}), words)).toEqual({ ended: true, conversationId: id });
  expect(box.heard.slice(0, 2).sort()).toEqual(["end local-a", `stop ${id}`]);
  expect(box.heard[2]).toBe(`${id} shows: Something was about to fill the disk. It had taken 5 GB.`);
  expect(box.heard[3]).toMatch(/is told: Something was about to fill the disk\. It had taken 5 GB\.\n“dd” was started in \/opt\/data\/workspace\/shop\. Look at/);
});

it("never says that it is over while it isn't, and says so only once", async () => {
  const { id } = createConversation({ title: "A shop", source: "chat" });
  setEngineRef(id, "local-b");
  const shown = () => box.heard.filter((line) => line.startsWith(`${id} shows`));
  box.ended = false;
  for (const again of [false, true, true]) expect(await stopRunaway(work({ id: "local-b" }), { ...words, again })).toEqual({ ended: false, conversationId: id });
  expect(shown()).toEqual([`${id} shows: Something was about to fill the disk. It goes on.`]);
  box.ended = true;
  await stopRunaway(work({ id: "local-b" }), { ...words, again: true });
  expect(shown().slice(1)).toEqual([`${id} shows: Something was about to fill the disk. It had taken 5 GB.`]);
});

it("takes a program without a name for one of the only conversation where something goes on", async () => {
  const code = work({ kind: "unknown", id: "42", program: "python" });
  expect(await stopRunaway(code, words)).toEqual({ ended: true, conversationId: null });
  box.busy = "talk_1";
  expect(await stopRunaway(code, words)).toEqual({ ended: true, conversationId: "talk_1" });
  expect(box.heard).toContain("stop talk_1");
  // What a helper has started is none of its business.
  expect(await stopRunaway({ ...code, user: "10001:10001" }, words)).toEqual({ ended: true, conversationId: null });
});

it("lets the report of a helper's job say it, which knows it before its programs end", async () => {
  const job = startJob({ kind: "coding", subject: "claude", title: "Claude Code is working on shop", conversationId: "talk_1" }, () => new Promise(() => {}));
  const one = work({ kind: "job", id: job.id });
  expect(nameOf(one)).toBe("Claude Code");
  expect(await stopRunaway(one, words)).toEqual({ ended: true, conversationId: "talk_1" });
  expect(box.heard).toEqual([`${job.id} hears: Something was about to fill the disk. It had taken 5 GB.`, `end ${job.id}`]);
});

it("knows of no conversation for a terminal, for one that is deleted, or for a job that nobody remembers", async () => {
  Object.assign(box, { ended: false, busy: "talk_1" });
  for (const one of [work({ kind: "terminal", id: "term_1" }), work({ id: "local-gone" }), work({ kind: "job", id: "job_old" })]) {
    expect(nameOf(one)).toBeNull();
    expect(await stopRunaway(one, words)).toEqual({ ended: false, conversationId: null });
  }
  expect(box.heard).toEqual(["end term_1", "end local-gone", "end job_old"]);
});

it("names a file the way the owner knows it", () => {
  expect(["/opt/data/workspace/shop/a.log", "/workspace/shop/a.log", "/home/helper/.npm/x"].map(inWorkspace)).toEqual(["shop/a.log", "shop/a.log", "/home/helper/.npm/x"]);
});
