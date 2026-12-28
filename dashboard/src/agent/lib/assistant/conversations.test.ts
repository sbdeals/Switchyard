import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { askOwner, decide, getApproval } from "../core/approvals";
import { all, closeDb, db } from "../core/db";
import { subscribe } from "../core/live";
import type { LiveEvent } from "../core/types";
import {
  addMessage, answerOf, asWritten, createConversation, deleteConversation, engineRef, isTold, listConversations, listMessages, noteStop, openAnswers, openStops, setEngineRef, startAnswer, stopHeard,
  stopsOf, titleFrom, type Asked,
} from "./conversations";
import { loadConversation } from "./loaded";

let heard: LiveEvent[] = [];
let stop = () => {};

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_DB", ":memory:");
  closeDb();
  heard = [];
  stop = subscribe((event) => heard.push(structuredClone(event)));
});
afterEach(() => {
  stop();
  closeDb();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("titles", () => {
  it("uses what was asked, cut at a word", () => {
    expect(titleFrom("  Is everything\nOK? ")).toBe("Is everything OK?");
    expect(titleFrom("Put a page online for my shop's opening hours, and get rid of the old test shop."))
      .toBe("Put a page online for my shop's opening hours, and get rid…");
    expect(titleFrom("")).toBe("New conversation");
    expect(titleFrom("x".repeat(100))).toBe(`${"x".repeat(60)}…`);
  });
});

describe("conversations", () => {
  it("lists the one that was used last first", () => {
    const first = createConversation({ title: "First" });
    const second = createConversation({ title: "Second", source: "alert" });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1_000);
    addMessage({ conversationId: first.id, role: "owner", content: "Hello" });
    expect(listConversations().map((one) => one.title)).toEqual(["First", "Second"]);
    // What is only found out now moves nothing.
    addMessage({ conversationId: second.id, role: "assistant", content: "The helper is back", at: Date.now() - 60_000 });
    expect(listConversations().map((one) => one.title)).toEqual(["First", "Second"]);
    expect(second.source).toBe("alert");
  });

  it("lets the page go back to the beginning of a long one", () => {
    const talk = createConversation();
    const said = Array.from({ length: 5 }, (_, i) => addMessage({ conversationId: talk.id, role: "owner", content: `${i}` }).id);
    addMessage({ conversationId: createConversation().id, role: "owner", content: "Somewhere else" });
    const page = (before?: string) => { const { messages, earlier } = loadConversation(talk.id, before, 2)!; return [messages.map(({ content }) => content).join(""), earlier]; };
    expect(page()).toEqual(["34", true]);
    expect(page(said[3])).toEqual(["12", true]);
    expect(page(said[1])).toEqual(["0", false]);
    expect(page(said[0])).toEqual(["", false]);
    expect(loadConversation(talk.id)).toMatchObject({ earlier: false });
  });

  it("deletes the messages with the conversation", () => {
    const talk = createConversation();
    addMessage({ conversationId: talk.id, role: "owner", content: "Hello" });
    expect(deleteConversation(talk.id)).toBe(true);
    expect(all("SELECT id FROM messages")).toEqual([]);
    expect(deleteConversation(talk.id)).toBe(false);
  });

  it("deletes the questions that were asked in it, with all that they would have done", () => {
    const [talk, other] = [createConversation(), createConversation()];
    const ask = (conversationId: string, input: string) => askOwner({ actor: { kind: "assistant", name: "Friday", conversationId }, tool: "write_file", input: { input }, plan: { title: "Write a file", lines: [], risk: "change" } }).id;
    const [open, running, elsewhere] = [ask(talk.id, "a letter"), ask(talk.id, "another one"), ask(other.id, "a letter")];
    decide(running, "approved", "owner@example.test");
    deleteConversation(talk.id);
    expect(getApproval(open)).toBeNull();
    expect(getApproval(elsewhere)).not.toBeNull();
    // Somebody still waits to hear how this one ends.
    expect(getApproval(running)).toMatchObject({ status: "approved" });
  });

  it("knows what its engine still has to forget: every name that it ever had for it", () => {
    const [talk, other] = [createConversation(), createConversation()];
    setEngineRef(talk.id, "monday");
    setEngineRef(talk.id, null);
    setEngineRef(talk.id, "tuesday");
    setEngineRef(other.id, "stays");
    deleteConversation(talk.id);
    // It was just being made while the owner deleted it.
    setEngineRef(talk.id, "late");
    expect(all("SELECT ref FROM engine_sessions WHERE conversation_id IS NULL ORDER BY ref")).toEqual([{ ref: "late" }, { ref: "monday" }, { ref: "tuesday" }]);
  });

  it("tells nobody about a conversation that is gone when an answer in it ends", () => {
    const talk = createConversation();
    const answer = startAnswer(talk.id);
    deleteConversation(talk.id);
    heard = [];
    answer.finish("failed", "It couldn't hear you.");
    expect(heard.filter(({ type }) => type === "conversation")).toEqual([]);
  });

  it("keeps what the engine calls it", () => {
    const talk = createConversation();
    expect(engineRef(talk.id)).toBeNull();
    setEngineRef(talk.id, "session-1");
    expect(engineRef(talk.id)).toBe("session-1");
  });
});

describe("an answer while it is being written", () => {
  it("tells the pages each piece and keeps the whole", () => {
    const talk = createConversation();
    const answer = startAnswer(talk.id, "a-model");
    answer.step({ id: "s1", title: "Looked at your apps" });
    answer.write("Your ");
    answer.write("shop runs.");
    answer.step({ id: "s1", state: "done" });
    expect(heard.flatMap((event) => (event.type === "delta" ? [[event.at, event.text]] : []))).toEqual([[0, "Your "], [5, "shop runs."]]);
    answer.finish("done");
    const [saved] = listMessages(talk.id);
    expect(saved).toMatchObject({ content: "Your shop runs.", status: "done", model: "a-model" });
    expect(saved.steps).toHaveLength(1);
    expect(saved.steps[0]).toMatchObject({ title: "Looked at your apps", state: "done" });
    expect(saved.steps[0].ms).toBeGreaterThanOrEqual(0);
    // Late pieces of a finished answer are dropped.
    answer.write(" And more.");
    expect(listMessages(talk.id)[0].content).toBe("Your shop runs.");
  });

  it("doesn't call something done that Switchyard was doing when it was restarted", () => {
    vi.useFakeTimers();
    const { id } = createConversation();
    const answer = startAnswer(id);
    answer.step({ id: "a", title: "Putting the shop online", ours: true });
    answer.step({ id: "b", title: "Counting files in its own computer" });
    vi.advanceTimersByTime(1_000);
    const [open] = openAnswers();
    open.answer.finish("done");
    expect(listMessages(id)[0].steps).toMatchObject([{ state: "failed", detail: "Cut off: Switchyard was restarted" }, { state: "done" }]);
    vi.useRealTimers();
  });

  it("saves it on the way, so that a restart loses at most a moment", () => {
    vi.useFakeTimers();
    const talk = createConversation();
    const answer = startAnswer(talk.id);
    answer.write("Half an ans");
    expect(listMessages(talk.id)[0].content).toBe("");
    vi.advanceTimersByTime(1_000);
    expect(listMessages(talk.id)[0].content).toBe("Half an ans");
    answer.write("wer");
    vi.advanceTimersByTime(1_000);
    expect(openAnswers()[0].answer.message).toMatchObject({ content: "Half an answer", status: "streaming" });
    vi.useRealTimers();
  });

  it("tells a page what couldn't be saved, too", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { id } = createConversation();
    const { id: message } = startAnswer(id);
    db().exec("CREATE TEMP TRIGGER full BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END");
    // Nobody else holds on to an answer that has ended.
    const ends = () => { const answer = answerOf(listMessages(id)[0]); answer.write("All good."); answer.finish("done"); };
    ends();
    setFlagsFromString("--expose_gc");
    await new Promise((resolve) => setTimeout(resolve, 5));
    (runInNewContext("gc") as () => void)();
    const [saved] = listMessages(id);
    expect(saved).toMatchObject({ id: message, status: "streaming", content: "" });
    expect(asWritten(saved)).toMatchObject({ status: "done", content: "All good." });
  });

  it("saves at once what begins, ends or waits for the owner: a question that waits needs its place after a crash, too", () => {
    const { id } = createConversation();
    const answer = startAnswer(id);
    const saved = () => listMessages(id)[0].steps;
    answer.step({ id: "s", title: "Delete “shop”" });
    expect(saved()).toMatchObject([{ state: "running" }]);
    answer.step({ id: "s", state: "waiting", approvalId: "ask" });
    expect(saved()).toMatchObject([{ state: "waiting", approvalId: "ask" }]);
    answer.step({ id: "s", detail: "Still waiting" });
    expect(saved()[0].detail).toBeUndefined();
  });

  it("keeps everything that it takes to ask again until it has ended", () => {
    const { id } = createConversation();
    const asked: Asked = { text: "What is this?", files: ["cake.jpg"], event: false, fresh: false, onlyAsks: true };
    const answer = startAnswer(id, "a-model", { question: "q1", asked });
    answer.step({ id: "s", title: "Looks around" });
    expect(openAnswers()).toMatchObject([{ question: "q1", asked, answer: { id: answer.id } }]);
    answer.finish("done");
    expect(openAnswers()).toEqual([]);
    expect(all<{ meta: string }>("SELECT meta FROM messages").map(({ meta }) => JSON.parse(meta))).toEqual([{ question: "q1" }]);
    expect([isTold(id, "q1"), isTold(id, "q2")]).toEqual([true, false]);
  });

  it("shows a page all of it, also what isn't saved yet: a page that is behind would load again with every word", () => {
    vi.useFakeTimers();
    const talk = createConversation();
    const answer = startAnswer(talk.id);
    answer.write("Your shop ");
    answer.step({ id: "s", title: "Looked at your apps" });
    const [shown] = loadConversation(talk.id)!.messages;
    expect(shown).toMatchObject({ content: "Your shop ", status: "streaming", steps: [{ title: "Looked at your apps", state: "running" }] });
    // It is a picture of that moment, not the answer itself.
    answer.write("runs.");
    answer.step({ id: "s", state: "done" });
    expect(shown).toMatchObject({ content: "Your shop ", steps: [{ state: "running" }] });
    vi.useRealTimers();
  });

  it("doesn't call its helpers back at the end: they say themselves when they are", () => {
    for (const status of ["done", "stopped", "failed"] as const) {
      const talk = createConversation();
      const answer = startAnswer(talk.id);
      answer.step({ id: "h", title: "A helper is on it", helper: "h" });
      answer.step({ id: "s", title: "Looked around" });
      answer.finish(status);
      expect(listMessages(talk.id)[0].steps.map((step) => step.state)).toEqual(["running", status === "done" ? "done" : "failed"]);
    }
  });

  it("says why it failed, and leaves no step running", () => {
    const talk = createConversation();
    const answer = startAnswer(talk.id);
    answer.step({ id: "s", title: "Put shop online" });
    answer.finish("failed", "The model doesn't answer.");
    expect(listMessages(talk.id)[0]).toMatchObject({ status: "failed", problem: "The model doesn't answer.", steps: [{ state: "failed" }] });
  });
});

describe("what the owner has stopped", () => {
  it("is owed to the engine until it has heard it, also after a restart", () => {
    const [mine, other] = [createConversation(), createConversation()];
    for (const { id } of [mine, other]) startAnswer(id).finish("stopped");
    const before = Date.now();
    noteStop(mine.id);
    expect(openStops()).toEqual([mine.id]);
    // Until then whatever comes of it was begun before.
    expect(stopsOf(mine.id).at).toBeGreaterThanOrEqual(before);
    stopHeard(mine.id, ["d1"]);
    expect(openStops()).toEqual([]);
    startAnswer(mine.id).finish("stopped");
    noteStop(mine.id);
    stopHeard(mine.id, ["p1"]);
    expect(stopsOf(mine.id)).toEqual({ at: expect.any(Number), jobs: ["d1", "p1"] });
    expect(stopsOf(other.id)).toEqual({ at: 0, jobs: [] });
    // A conversation in which nothing was answered yet has nothing to stop.
    noteStop(createConversation().id);
    expect(openStops()).toEqual([]);
  });
});
