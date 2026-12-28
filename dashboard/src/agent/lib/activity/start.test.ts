import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConversation, startAnswer } from "../assistant/conversations";
import { listActivity, recordActivity } from "../core/activity";
import { currentActor, SYSTEM } from "../core/actor";
import { askOwner } from "../core/approvals";
import { closeDb, run } from "../core/db";
import { asOneAction } from "../core/grouping";
import { subscribe } from "../core/live";
import type { Actor, LiveEvent } from "../core/types";
import { following } from "./calls";
import { look } from "./deployments";
import { startActivity } from "./start";

vi.mock("server-only", () => ({}));
const signIn = vi.hoisted(() => ({ has: true, problem: null as Error | null, tries: 0 }));
vi.mock("../dokploy", () => ({
  hasSystemCredentials: () => signIn.has,
  withSystemSession: async (work: () => Promise<unknown>) => { signIn.tries++; if (signIn.problem) throw signIn.problem; return work(); },
}));
const { cameBack } = vi.hoisted(() => ({ cameBack: vi.fn() }));
vi.mock("../assistant/engine", () => ({ cameBack }));
vi.mock("./deployments", async (original) => ({ ...(await original<typeof import("./deployments")>()), look: vi.fn(async () => false) }));

const sam: Actor = { kind: "owner", name: "Sam" };
const looks = () => vi.mocked(look).mock.calls.length;

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_DB", ":memory:");
  vi.useFakeTimers();
  vi.mocked(look).mockReset().mockResolvedValue(false);
  Object.assign(signIn, { has: true, problem: null, tries: 0 });
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); closeDb(); vi.unstubAllEnvs(); vi.restoreAllMocks(); Object.assign(following, { active: false, wake: () => {} }); });

describe("looking at Dokploy while nobody is looking", () => {
  it("looks often while something runs, seldom otherwise, and as Switchyard itself", async () => {
    const actors: unknown[] = [];
    vi.mocked(look).mockImplementation(async () => { actors.push(currentActor()); return actors.length === 1; });
    startActivity();
    await vi.advanceTimersByTimeAsync(10);
    expect(following.active).toBe(true);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(looks()).toBe(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(looks()).toBe(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(looks()).toBe(3);
    expect(actors).toEqual([SYSTEM, SYSTEM, SYSTEM]);
  });

  it("looks soon after a call, and never twice at the same time", async () => {
    startActivity();
    await vi.advanceTimersByTimeAsync(10);
    let end: (busy: boolean) => void = () => {};
    vi.mocked(look).mockImplementation(() => new Promise((resolve) => { end = resolve; }));
    following.wake();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(looks()).toBe(2);
    following.wake();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(looks()).toBe(2);
    end(false);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(looks()).toBe(3);
  });

  it("promises nothing without a sign-in of its own, and begins as soon as there is one", async () => {
    signIn.has = false;
    startActivity();
    await vi.advanceTimersByTimeAsync(10);
    expect(following.active).toBe(false);
    expect(looks()).toBe(0);
    signIn.has = true;
    await vi.advanceTimersByTimeAsync(21_000);
    expect(following.active).toBe(true);
  });

  it("doesn't lose its head when Dokploy is away for a moment, and admits it when it stays away", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { id } = recordActivity({ actor: sam, action: "application.deploy", title: "Put shop online", result: "waiting" });
    run("INSERT INTO deployments (service_id, called_at, title, entry_id) VALUES ('a1', 1, 'Manual deployment', ?)", id);
    startActivity();
    await vi.advanceTimersByTimeAsync(10);
    signIn.problem = new TypeError("fetch failed");
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(listActivity()[0].result).toBe("waiting");
    await vi.advanceTimersByTimeAsync(12 * 60_000);
    expect(listActivity()[0].result).toBe("unknown");
    // Nobody waits longer than necessary once it is back.
    signIn.problem = null;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(looks()).toBe(2);
  });

  it("doesn't knock every few seconds, or fill the log, when Dokploy sends it away", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    signIn.problem = new Error("Wrong password");
    startActivity();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(looks()).toBe(0);
    expect(signIn.tries).toBeLessThan(20);
    expect(warn).toHaveBeenCalledTimes(1);
    signIn.problem = null;
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 10);
    expect(looks()).toBe(1);
  });
});

describe("a question nobody answers", () => {
  it("leaves the pages that are open when it runs out, also without a sign-in for Dokploy", async () => {
    signIn.has = false;
    const { id } = askOwner({ actor: { kind: "assistant", name: "Friday" }, tool: "delete_app", input: {}, plan: { title: "Delete “shop”", lines: [], risk: "danger" }, ttlMs: 60_000 });
    startActivity();
    const heard: LiveEvent[] = [];
    const stop = subscribe((event) => heard.push(event));
    await vi.advanceTimersByTimeAsync(59_000);
    expect(heard).toEqual([]);
    await vi.advanceTimersByTimeAsync(30_000);
    stop();
    expect(heard).toMatchObject([{ type: "approval", approval: { id, status: "expired" } }, { type: "activity", entry: { result: "refused", approvalId: id } }]);
  });
});

describe("after a restart", () => {
  it("keeps a live setup open on first Wake up and closes the old one with the same title", async () => {
    const entry = { actor: sam, action: "kit.install", title: "Set up Paperless" };
    const old = recordActivity({ ...entry, result: "waiting" });
    const { id } = await asOneAction(entry, async () => {
      startActivity();
      const activity = listActivity();
      expect(activity.find((item) => item.id === old.id)?.result).toBe("failed");
      expect(activity.find((item) => item.id !== old.id)?.result).toBe("waiting");
    });
    expect(listActivity().find((item) => item.id === id)?.result).toBe("done");
  });

  it("closes what nobody can finish any more, and leaves the deployments that go on", () => {
    recordActivity({ actor: { kind: "assistant", name: "Friday" }, action: "assistant.publish_page", title: "Put blog online", result: "waiting" });
    const { id } = recordActivity({ actor: sam, action: "application.deploy", title: "Put shop online", result: "waiting" });
    recordActivity({ actor: sam, action: "application.stop", title: "Stopped shop", result: "done" });
    run("INSERT INTO deployments (service_id, called_at, title, entry_id) VALUES ('a1', 1, 'Manual deployment', ?)", id);
    startActivity();
    expect(listActivity().map(({ title, result, error }) => [title, result, error])).toEqual([
      ["Stopped shop", "done", null], ["Put shop online", "waiting", null],
      ["Put blog online", "failed", "Switchyard was restarted while this was running. Check whether it was done."],
    ]);
  });

  describe("of something that the assistant wanted to tell about", () => {
    const begins = (conversationId: string, title: string, action = "assistant.papers_add") =>
      recordActivity({ actor: { kind: "assistant", name: "Friday", conversationId }, action, title, result: "waiting" });
    const told = () => cameBack.mock.calls.map(([id, since, { event }]) => [id, since, event]);
    beforeEach(() => { cameBack.mockReset(); });

    it("tells its conversation, also when it goes on without Switchyard", () => {
      const { id } = createConversation();
      startAnswer(id).finish("done");
      const paper = begins(id, "bill.pdf is being read");
      const app = begins(id, "Put blog online: it is still being built");
      run("INSERT INTO deployments (service_id, called_at, title, entry_id) VALUES ('a1', 1, 'Manual deployment', ?)", app.id);
      startActivity();
      expect(told()).toEqual([
        [id, paper.at, "Switchyard was restarted during this: “bill.pdf is being read”"],
        [id, app.at, "Switchyard was restarted during this: “Put blog online: it is still being built”"],
      ]);
    });

    it("doesn't tell it twice: an answer that is still open hears it by itself, and a coding helper has its own words", () => {
      const { id } = createConversation();
      startAnswer(id);
      begins(id, "Add bill.pdf to the papers");
      begins(createConversation().id, "Hand blog to Codex", "assistant.give_to_coder");
      recordActivity({ actor: sam, action: "application.deploy", title: "Put shop online", result: "waiting" });
      startActivity();
      expect(told()).toEqual([]);
    });
  });

  it("looks all the same when nothing can be written down, because the disk is full", async () => {
    recordActivity({ actor: sam, action: "assistant.publish_page", title: "Put blog online", result: "waiting" });
    run("CREATE TRIGGER full BEFORE UPDATE ON activity BEGIN SELECT RAISE(FAIL, 'database or disk is full'); END");
    expect(startActivity).toThrow("full");
    await vi.advanceTimersByTimeAsync(10);
    expect(looks()).toBe(1);
  });
});
