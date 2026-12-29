import { describe, expect, it } from "vitest";
import type { Approval, LiveEvent, Message, Step } from "@/agent/lib/core/types";
import { applyLive, applyNews, caughtUp, further, reloaded, settled, stillThinking, toAskAgain, withApproval } from "./conversation-state";

const message = (id: string, change: Partial<Message> = {}): Message => ({
  id, conversationId: "talk", role: "assistant", content: "", steps: [], status: "streaming", model: null, createdAt: 0, finishedAt: null, ...change,
});
const delta = (at: number, text: string, messageId = "m2"): LiveEvent => ({ type: "delta", conversationId: "talk", messageId, at, text });

describe("while no answer has come yet", () => {
  it("says for how long, once that is more than a minute", () => {
    const from = (now: number, steps: Partial<Step>[] = []) => stillThinking(message("m2", { createdAt: 1_000, steps: steps as Step[] }), now);
    expect([0, 40_000, 65_000, 185_000].map((now) => from(now))).toEqual([
      { text: "Thinking", long: false }, { text: "Thinking", long: false }, { text: "Thinking for a minute", long: false }, { text: "Thinking for 3 minutes", long: true },
    ]);
    // It has done something meanwhile: the silence began after that.
    expect(from(185_000, [{ startedAt: 60_000, ms: 50_000 }])).toEqual({ text: "Thinking for a minute", long: false });
  });
});

describe("news about a conversation", () => {
  it("adds pieces of an answer in order", () => {
    const start = [message("m1", { role: "owner" }), message("m2")];
    const one = applyLive(start, "talk", delta(0, "Your shop "))!;
    const two = applyLive(one, "talk", delta(10, "runs."))!;
    expect(two[1].content).toBe("Your shop runs.");
    expect(start[1].content).toBe("");
  });

  it("does not repeat a piece that was already in the loaded page", () => {
    const loaded = [message("m2", { content: "Your shop ru" })];
    expect(applyLive(loaded, "talk", delta(5, "shop"))![0].content).toBe("Your shop ru");
    expect(applyLive(loaded, "talk", delta(10, "runs."))![0].content).toBe("Your shop runs.");
  });

  it("asks for the whole again when a piece is missing", () => {
    expect(applyLive([message("m2", { content: "Your" })], "talk", delta(12, "runs."))).toBeNull();
    expect(applyLive([], "talk", delta(0, "Hello"))).toBeNull();
  });

  it("puts messages where they belong, and changes known ones", () => {
    const list = [message("m1"), message("m3")];
    const withSecond = applyLive(list, "talk", { type: "message", message: message("m2") })!;
    expect(withSecond.map((one) => one.id)).toEqual(["m1", "m2", "m3"]);
    const done = applyLive(withSecond, "talk", { type: "message", message: message("m2", { status: "done", content: "Yes." }) })!;
    expect(done).toHaveLength(3);
    expect(done[1]).toMatchObject({ status: "done", content: "Yes." });
  });

  it("changes a step instead of adding it twice", () => {
    const step: Step = { id: "s", title: "Put shop online", state: "running", startedAt: 1, ms: null };
    const event = (change: Partial<Step>): LiveEvent => ({ type: "step", conversationId: "talk", messageId: "m2", step: { ...step, ...change } });
    const one = applyLive([message("m2")], "talk", event({}))!;
    const two = applyLive(one, "talk", event({ state: "done", ms: 900 }))!;
    expect(two[0].steps).toEqual([{ ...step, state: "done", ms: 900 }]);
  });

  it("leaves other conversations alone", () => {
    const list = [message("m2")];
    expect(applyLive(list, "talk", { type: "delta", conversationId: "other", messageId: "x", at: 0, text: "Hi" })).toBe(list);
    expect(applyLive(list, "talk", { type: "message", message: message("x", { conversationId: "other" }) })).toBe(list);
    expect(applyLive(list, "talk", { type: "apps" })).toBe(list);
  });
});

describe("a conversation on the screen", () => {
  const conversation = { id: "talk", title: "The shop", source: "chat" as const, createdAt: 0, updatedAt: 0 };
  const approval = (id: string, conversationId: string | null, status: Approval["status"] = "waiting") => ({ id, status, actor: { id: "a", kind: "assistant", name: "Friday", conversationId } }) as unknown as Approval;
  const shown = { conversation, messages: [message("m2", { content: "Your" })], earlier: false, approvals: [approval("a1", "talk")] };

  it("hears about its own questions, and not about those of another assistant or another conversation", () => {
    const later = applyNews(shown, { type: "approval", approval: approval("a1", "talk", "done") })!;
    expect(later.approvals.map(({ status }) => status)).toEqual(["done"]);
    expect(applyNews(shown, { type: "approval", approval: approval("a2", "talk") })!.approvals).toHaveLength(2);
    for (const other of ["elsewhere", null]) expect(applyNews(shown, { type: "approval", approval: approval("a3", other) })).toBe(shown);
  });

  it.each(["done", "failed", "expired", "refused"] as const)("keeps a %s decision when an older answer arrives late", (status) => {
    const ended = applyNews(shown, { type: "approval", approval: approval("a1", "talk", status) })!;
    // A fast action may finish over the live connection before the POST returns.
    const late = withApproval(ended, approval("a1", "talk", "approved"));
    expect(late.approvals[0].status).toBe(status);
    expect(caughtUp(ended, [{ type: "approval", approval: shown.approvals[0] }]).approvals).toEqual(ended.approvals);
  });

  it("takes its new title, and not that of another one", () => {
    expect(applyNews(shown, { type: "conversation", conversation: { ...conversation, title: "Flour" } })!.conversation.title).toBe("Flour");
    expect(applyNews(shown, { type: "conversation", conversation: { ...conversation, id: "other", title: "Flour" } })).toBe(shown);
  });

  it("says that it missed something", () => {
    expect(applyNews(shown, delta(12, "runs."))).toBeNull();
  });

  it("knows at once what was written while it was on its way", () => {
    // The server looked after "Your shop"; the page heard the pieces from "Your" on.
    const news = [delta(4, " shop"), delta(9, " runs"), { type: "approval", approval: approval("a1", "talk", "approved") } as LiveEvent, delta(14, ".")];
    const loaded = { ...shown, messages: [message("m2", { content: "Your shop" })] };
    const now = caughtUp(loaded, news);
    expect(now.messages[0].content).toBe("Your shop runs.");
    expect(now.approvals[0].status).toBe("approved");
    expect(caughtUp(loaded, [])).toBe(loaded);
    // A piece that doesn't fit is left out: the next one makes the page ask again.
    expect(caughtUp(loaded, [delta(40, "x")]).messages[0].content).toBe("Your shop");
  });
});

describe("asking once more", () => {
  const owner = message("m1", { role: "owner", content: "Delete the old shop", status: "done" });
  const answer = (status: Message["status"], id = "m2") => message(id, { status });

  it("is offered under an answer that failed or was stopped", () => {
    expect(["failed", "stopped", "done", "streaming"].map((status) => toAskAgain([owner, answer(status as Message["status"])]))).toEqual([owner.content, owner.content, null, null]);
  });

  it("isn't under one that nobody asked for: it would repeat an order that was carried out long ago", () => {
    expect(toAskAgain([owner, answer("done"), answer("failed", "m3")])).toBeNull();
    expect(toAskAgain([answer("failed")])).toBeNull();
    expect(toAskAgain([])).toBeNull();
  });
});

describe("the beginning of a long conversation", () => {
  const list = (...ids: string[]) => ids.map((id) => message(id));
  const ids = (page: { messages: Message[]; earlier: boolean }) => [page.messages.map(({ id }) => id).join(" "), page.earlier];

  it("comes in front of what is there, once", () => {
    const shown = { messages: list("m3", "m4"), earlier: true };
    const more = further(shown, { messages: list("m1", "m2"), earlier: false });
    expect(ids(more)).toEqual(["m1 m2 m3 m4", false]);
    // Pressed twice.
    expect(ids(further(more, { messages: list("m1", "m2"), earlier: false }))).toEqual(["m1 m2 m3 m4", false]);
  });

  it("stays when the newest ones are loaded again, unless something would be missing in between", () => {
    const shown = { messages: list("m1", "m2", "m3", "m4"), earlier: false };
    expect(ids(reloaded(shown, { messages: list("m3", "m4", "m5"), earlier: true }))).toEqual(["m1 m2 m3 m4 m5", false]);
    expect(ids(reloaded(shown, { messages: list("m7", "m8"), earlier: true }))).toEqual(["m7 m8", true]);
    expect(ids(reloaded(shown, { messages: [], earlier: false }))).toEqual(["", false]);
    // An old answer goes on, because its card was only answered now: that is no reason to show it here.
    const late: LiveEvent[] = [{ type: "message", message: message("m2", { content: "Deleted." }) }, delta(0, "Deleted.", "m2")];
    for (const event of late) expect(applyLive(list("m3", "m4"), "talk", event, true)!.map(({ id }) => id)).toEqual(["m3", "m4"]);
    // What was just loaded is newer than what the page had.
    expect(reloaded(shown, { messages: [message("m3"), message("m4", { content: "Done." })], earlier: true }).messages.at(-1)?.content).toBe("Done.");
  });
});

describe("a step that waited for an OK", () => {
  const step: Step = { id: "s", title: "Delete “shop”", state: "waiting", startedAt: 1, ms: null, approvalId: "ask" };
  const answered = (change: Partial<Approval>) => settled(step, new Map([["ask", { id: "ask", status: "waiting", decidedAt: null, result: null, ...change } as Approval]]));

  it("shows how it ended, however late the answer came", () => {
    expect(answered({ status: "done", result: "Deleted shop", decidedAt: 90 })).toMatchObject({ state: "done", title: "Deleted shop" });
    expect(answered({ status: "failed", result: null })).toMatchObject({ state: "failed", title: "Delete “shop”" });
    expect(answered({ status: "refused" })).toMatchObject({ state: "refused", title: "Delete “shop”" });
    expect(answered({ status: "expired" })).toMatchObject({ state: "refused" });
    // It counts from the OK, not from the question.
    expect(answered({ status: "approved", decidedAt: 90 })).toMatchObject({ state: "running", startedAt: 90 });
  });

  it("is left alone as long as it waits, and so is every other step", () => {
    expect(answered({})).toBe(step);
    expect(settled(step, new Map())).toBe(step);
    const done: Step = { ...step, state: "done" };
    expect(settled(done, new Map([["ask", { status: "refused" } as Approval]]))).toBe(done);
  });
});
