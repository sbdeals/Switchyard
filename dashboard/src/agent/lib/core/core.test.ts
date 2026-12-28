import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { actAs, currentActor } from "./actor";
import { listActivity, recordActivity } from "./activity";
import {
  approvalInput, askOwner, closeInterruptedApprovals, decide, finishApproval, getApproval, listApprovals, waitForOutcome,
} from "./approvals";
import { closeDb, run } from "./db";
import { asOneAction } from "./grouping";
import { publish, subscribe } from "./live";
import { changeSettings, getSettings } from "./settings";
import type { Actor, LiveEvent, Plan } from "./types";
import { dropSecret, putSecret, secretInfo, secretValues, takeSecret } from "./vault";

vi.mock("server-only", () => ({}));

const friday: Actor = { kind: "assistant", name: "Friday", conversationId: "con_1" };
const plan: Plan = { title: "Delete test-shop", lines: ["Delete the app test-shop"], risk: "danger", final: true };

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_DB", ":memory:");
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "a-test-secret");
});
afterEach(() => { closeDb(); vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("vault", () => {
  it("gives a key back, and shows only a hint of it", () => {
    putSecret("brain.openai", "sk-abcdefghijklmnop1234");
    expect(takeSecret("brain.openai")).toBe("sk-abcdefghijklmnop1234");
    expect(secretInfo("brain.")).toMatchObject([{ name: "brain.openai", hint: "sk-a…1234", readable: true }]);
    expect(JSON.stringify(secretInfo())).not.toContain("efghijkl");
    dropSecret("brain.openai");
    expect(takeSecret("brain.openai")).toBeNull();
  });

  it("says nothing at all about a short password", () => {
    putSecret("short", "hunter2");
    expect(secretInfo()[0].hint).toBe("••••");
  });

  it("cannot be read without the secret, or under another name", () => {
    putSecret("a", "value-of-a");
    run("UPDATE secrets SET name = 'b'");
    expect(takeSecret("b")).toBeNull();
    putSecret("a", "value-of-a");
    vi.stubEnv("SWITCHYARD_SESSION_SECRET", "another-secret");
    expect(takeSecret("a")).toBeNull();
    expect(secretInfo().every((entry) => !entry.readable)).toBe(true);
    expect(secretValues()).toEqual([]);
  });
});

describe("settings", () => {
  it("starts with careful defaults and tells the pages about a change", () => {
    expect(getSettings("assistant")).toMatchObject({ on: false, care: "risky", internet: false });
    const heard: LiveEvent[] = [];
    const stop = subscribe((event) => heard.push(event));
    changeSettings("assistant", { name: "Max" });
    stop();
    expect(getSettings("assistant")).toMatchObject({ name: "Max", care: "risky" });
    expect(heard).toEqual([{ type: "settings", area: "assistant" }]);
  });
});

describe("live", () => {
  it("reaches every page, also when one of them breaks", () => {
    const heard: string[] = [];
    const stops = [subscribe(() => { throw new Error("closed"); }), subscribe((event) => heard.push(event.type))];
    publish({ type: "apps" });
    stops.forEach((stop) => stop());
    publish({ type: "apps" });
    expect(heard).toEqual(["apps"]);
  });
});

describe("activity", () => {
  it("remembers who did what, newest first, page by page", () => {
    for (let i = 1; i <= 5; i++) {
      recordActivity({
        actor: friday, action: "application.deploy", title: `Put app-${i} online`, result: "done", ms: 12,
        target: { kind: "application", id: `a${i}`, name: `app-${i}`, project: "Shop" },
      });
    }
    recordActivity({ actor: { kind: "owner", name: "me@example.test" }, action: "project.create", title: "Made a project", result: "done" });
    const first = listActivity({ actor: "assistant", limit: 2 });
    expect(first.map((entry) => entry.title)).toEqual(["Put app-5 online", "Put app-4 online"]);
    expect(first[0]).toMatchObject({ actor: friday, target: { id: "a5", project: "Shop" }, ms: 12 });
    expect(listActivity({ actor: "assistant", limit: 2, before: first[1].id })[0].title).toBe("Put app-3 online");
    expect(listActivity({ targetId: "a2" })).toHaveLength(1);
    expect(listActivity({ conversationId: "con_1" })).toHaveLength(5);
  });
});

describe("actor", () => {
  it("follows the work, also after waiting, and does not leak", async () => {
    expect(currentActor()).toBeUndefined();
    await actAs(friday, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      expect(currentActor()).toBe(friday);
    });
    expect(currentActor()).toBeUndefined();
  });
});

describe("approvals", () => {
  const ask = (input: Record<string, unknown> = { app: "test-shop" }, actor = friday) =>
    askOwner({ actor, tool: "delete_app", input, plan });

  it("runs exactly what the owner saw, once", () => {
    const { id } = ask();
    expect(listApprovals("waiting")).toHaveLength(1);
    expect(decide(id, "approved", "me@example.test")).toBe(true);
    expect(decide(id, "refused", "someone")).toBe(false);
    expect(decide(id, "approved", "someone")).toBe(false);
    expect(approvalInput(id).input).toEqual({ app: "test-shop" });
    finishApproval(id, "done", "Deleted test-shop.");
    expect(getApproval(id)).toMatchObject({ status: "done", decidedBy: "me@example.test", result: "Deleted test-shop." });
  });

  it("shows one card when the same thing is asked twice, two for different things", () => {
    expect(ask().id).toBe(ask().id);
    expect(ask({ app: "shop" }).id).not.toBe(ask().id);
    expect(ask(undefined, { kind: "agent", name: "Codex", keyId: "k1" }).id).not.toBe(ask().id);
  });

  it("lets an old question expire instead of running it", async () => {
    vi.useFakeTimers();
    const { id, expiresAt } = ask();
    const waiting = waitForOutcome(id, 60 * 60_000 * 24);
    vi.advanceTimersByTime(13 * 60 * 60_000);
    expect(decide(id, "approved", "me@example.test")).toBe(false);
    await expect(waiting).resolves.toMatchObject({ status: "expired" });
    // Whoever was away finds it in the list, at the time it ran out.
    expect(listActivity()).toMatchObject([{ at: expiresAt, actor: friday, title: plan.title, result: "refused", detail: expect.stringContaining("Nobody answered"), approvalId: id }]);
  });

  it("wakes the assistant when it was carried out, not when it was only approved", async () => {
    const { id } = ask();
    let outcome: unknown = "none yet";
    const waiting = waitForOutcome(id, 5_000).then((result) => { outcome = result; });
    decide(id, "approved", "me@example.test");
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(outcome).toBe("none yet");
    finishApproval(id, "done", "Deleted.");
    await waiting;
    expect(outcome).toMatchObject({ status: "done" });
  });

  it("stops waiting after a while, or when the caller leaves", async () => {
    const { id } = ask();
    await expect(waitForOutcome(id, 5)).resolves.toBeNull();
    const caller = new AbortController();
    const waiting = waitForOutcome(id, 60_000, caller.signal);
    caller.abort();
    await expect(waiting).resolves.toBeNull();
    expect(getApproval(id)?.status).toBe("waiting");
  });

  it("does not leave an approved one hanging after a restart", () => {
    const { id } = ask();
    decide(id, "approved", "me@example.test");
    closeInterruptedApprovals();
    expect(getApproval(id)).toMatchObject({ status: "failed", result: expect.stringContaining("restarted") });
    expect(listActivity()).toMatchObject([{ title: plan.title, result: "failed", error: expect.stringContaining("restarted"), approvalId: id }]);
  });

  it("doesn't say it a second time when the work had begun and has its line", () => {
    const { id, actor } = ask();
    decide(id, "approved", "me@example.test");
    // The old process never ends it.
    void asOneAction({ actor, action: "assistant.delete_app", title: plan.title, approvalId: id }, () => new Promise(() => {}));
    closeInterruptedApprovals();
    expect(getApproval(id)?.status).toBe("failed");
    expect(listActivity()).toMatchObject([{ title: plan.title, result: "waiting", approvalId: id }]);
  });
});
