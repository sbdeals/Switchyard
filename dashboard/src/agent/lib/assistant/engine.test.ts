import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

/** A pretend engine: it notes what it is told, and the tests decide what it says. */
const engine = vi.hoisted(() => ({
  calls: [] as { method: string; params: Record<string, unknown> }[],
  watched: new Set<string>(),
  gone: new Set<string>(),
  sessions: 0,
  awake: true,
  /** It is on its way there. */
  waking: null as Promise<void> | null,
  /** What is sent takes a while. */
  slow: null as Promise<void> | null,
  /** So does its end. */
  ending: null as Promise<void> | null,
  /** And what it knows of a conversation. */
  looking: null as ((session: string) => Promise<void>) | null,
  /** What its helpers and programs were at work on then. */
  jobs: [] as string[],
  /** What it knows of a conversation, for whoever listens again. */
  notes: {} as Record<string, object>,
  hears: null as ((event: EngineEvent) => void) | null,
  replies: {} as Record<string, unknown>,
}));
vi.mock("./runtime", async () => {
  const { EngineError } = await import("./link");
  const { Refusal } = await import("../core/route");
  const note = (method: string, params: Record<string, unknown>) => { engine.calls.push({ method, params }); };
  const link = {
    watching: (session: string) => engine.watched.has(session),
    watch: async (session: string) => {
      await engine.looking?.(session);
      if (engine.gone.has(session)) throw new EngineError("storage_unavailable", 4001);
      engine.watched.add(session);
      if (engine.notes[session]) engine.hears?.({ type: "snapshot", session_id: session, payload: { pending: [], messages: [], ...engine.notes[session] } });
    },
    leave: (session: string) => { engine.watched.delete(session); },
    create: async () => { const session = `s${++engine.sessions}`; engine.watched.add(session); return session; },
    send: async (session: string, text: string, id: string, options: object) => { note("send", { session, text, id, ...options }); await engine.slow; return { admission_id: `a-${id}`, status: "queued" }; },
    quiet: async (session: string, names: string[], jobs: Set<string>) => { note("quiet", { session, names }); await engine.ending; for (const job of engine.jobs) jobs.add(job); },
    letGo: async (session: string, { admission_id }: { admission_id: string }) => note("letGo", { session, admission_id }),
    call: async (method: string, params: Record<string, unknown>) => {
      if (!engine.awake) throw new Error("not connected");
      note(method, params);
      const reply = engine.replies[method];
      if (reply instanceof Error) throw reply;
      return reply;
    },
  };
  return {
    connected: async () => { await engine.waking; if (!engine.awake) throw new Refusal("It doesn't wake up.", 503); return link; },
    line: async () => { await engine.waking; while (!engine.awake) await new Promise((resolve) => setTimeout(resolve, 1)); return link; },
    isConnected: () => engine.awake && !engine.waking, keepAssistant: () => {},
    listenToRuntime: ({ onEvent }: { onEvent(event: EngineEvent): void }) => { engine.hears = onEvent; },
  };
});
const shown = vi.hoisted(() => ({ asked: [] as string[][] }));
vi.mock("./pictures", () => ({ picturesOf: async (names: string[]) => { shown.asked.push(names); return names.filter((name) => name.endsWith(".jpg")).map((name) => `small ${name}`); } }));
const brain = vi.hoisted(() => ({ now: { label: "Test brain", local: true } as object | null, problem: null as string | null, state: { stage: "ready", text: "Test brain is ready." } }));
vi.mock("../models/brain", async (original) => ({
  ...await original<typeof import("../models/brain")>(), activeBrain: async () => brain.now,
}));
vi.mock("../models/state", () => ({ recentBrainProblem: () => brain.problem, brainState: () => brain.state }));
vi.mock("../gateway/redact", () => ({ safeForAssistant: async (text: string) => text.replaceAll("Plum-Cake-7741-tray", "***") }));

import { SYSTEM } from "../core/actor";
import { finishActivity, listActivity, recordActivity } from "../core/activity";
import { listApprovals } from "../core/approvals";
import { closeDb, db } from "../core/db";
import { publish, subscribe } from "../core/live";
import { changeSettings, getSettings } from "../core/settings";
import type { LiveEvent, Step } from "../core/types";
import * as registry from "../gateway/registry";
import * as dokploy from "../dokploy";
import { callTool } from "../gateway/run";
import { addMessage, createConversation, deleteConversation, getConversation, listConversations, listMessages } from "./conversations";
import { ask, cameBack, desktopTurn, forgetTalk, greet, happened, isAnswering, leaveTalk, onlyBusy, onEvent, placeOfCall, report, startEngine, stopAnswer, stopHelper, tell, terminalLines } from "./engine";
import type { EngineEvent, Note, PendingTurn } from "./link";
import { getPresence } from "./presence";

let heard: LiveEvent[] = [];
let off = () => {};
const sent = () => engine.calls.filter(({ method }) => method === "send").map(({ params }) => params as { session: string; text: string; id: string; event?: boolean });
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));
/** The engine counts the answers in a conversation. */
let answers = new Map<string, number>();
const say = (session: string, type: string, payload: Record<string, unknown> = {}, more: object = {}) =>
  onEvent({ type, session_id: session, payload, execution_generation: answers.get(session), ...more });
/** What is in its queue, as it tells it. */
const waits = (input_id: string, more: Partial<PendingTurn> = {}): PendingTurn => ({ admission_id: `a-${input_id}`, input_id, status: "queued", execution_generation: null, ...more });
/** It begins with the next thing in its queue. What that is it says a moment before. */
function begins(session: string, input_id: string, payload: Record<string, unknown> = {}) {
  const { admission_id } = waits(input_id);
  answers.set(session, (answers.get(session) ?? 0) + 1);
  say(session, "session.info", { pending: [waits(input_id, { automation: "display_kind" in payload })] }, { admission_id });
  say(session, "message.start", payload, { admission_id });
}
/** With what nobody typed it doesn't say what it is. */
const beginsWithLast = () => { const { session, id } = sent().at(-1)!; begins(session, id); };
/** One of its helpers has ended, and it tells itself. */
const comesBack = (session: string, delegation = "d1") => begins(session, JSON.stringify(["async_delegation", delegation, ""]), { display_kind: "async_delegation_complete", text: "[ASYNC DELEGATION BATCH COMPLETE]" });
const completes = (session: string, text = "Hi") => say(session, "message.complete", { outcome: "completed", text });
const last = (conversationId: string) => listMessages(conversationId).at(-1)!;
/** The steps as an open page shows them. The disk gets them a little later. */
const steps = (conversationId: string) => [...new Map(heard.flatMap((event) => (event.type === "step" && event.conversationId === conversationId ? [[event.step.id, event.step] as const] : []))).values()];

async function talk(text = "Hello", conversationId: string | null = null, source: "chat" | "voice" = "chat") {
  const { id } = await ask({ conversationId, text, source });
  await settled();
  const { session, id: question } = sent().at(-1)!;
  return { id, session, question, begin: () => begins(session, question, { user_submission_id: question, user_text: text }) };
}
/** One that has got its answer. */
async function answered(text = "Hello", conversationId: string | null = null) {
  const one = await talk(text, conversationId);
  one.begin();
  completes(one.session);
  return one;
}
/** Switchyard is started again. */
function restarted() {
  Object.assign((globalThis as { __switchyardEngine?: object }).__switchyardEngine!, { talks: new Map(), begun: false });
  engine.watched.clear();
  startEngine();
}

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_DB", ":memory:");
  closeDb();
  Object.assign(engine, { calls: [], watched: new Set(), gone: new Set(), awake: true, waking: null, slow: null, ending: null, looking: null, jobs: [], notes: {}, replies: {} });
  shown.asked = [];
  Object.assign(brain, { now: { label: "Test brain", local: true }, problem: null, state: { stage: "ready", text: "Test brain is ready." } });
  Object.assign((globalThis as { __switchyardEngine?: object }).__switchyardEngine!, { talks: new Map(), terminal: [], away: null, stoppedAt: 0 });
  changeSettings("assistant", { on: true });
  heard = [];
  answers = new Map();
  off = subscribe((event) => heard.push(structuredClone(event)));
});
afterEach(() => { off(); closeDb(); vi.unstubAllEnvs(); });

describe("asking", () => {
  it("says plainly what is missing", async () => {
    changeSettings("assistant", { on: false });
    await expect(talk()).rejects.toThrow("Your assistant is asleep. Wake it up under Settings first.");
    changeSettings("assistant", { on: true });
    Object.assign(brain, { now: null, state: { stage: "none", text: "No brain is chosen yet." } });
    await expect(talk()).rejects.toThrow("Nothing can answer yet. No brain is chosen yet. Choose one under Brain.");
    brain.now = { label: "Test brain" };
    await expect(ask({ conversationId: "talk_nowhere", text: "Hi", source: "chat" })).rejects.toThrow("doesn't exist anymore");
    expect(engine.calls).toEqual([]);
  });

  it("is one question when a page sends it again because it didn't hear that it had arrived", async () => {
    const page = (name: string, conversationId: string | null = null) => ask({ conversationId, text: "Delete the shop", source: "chat", name });
    const [one, two] = await Promise.all([page("p1"), page("p1")]);
    expect(two.id).toBe(one.id);
    // It had arrived, whatever has become of the assistant since.
    changeSettings("assistant", { on: false });
    expect((await page("p1", one.id)).id).toBe(one.id);
    changeSettings("assistant", { on: true });
    await settled();
    expect([listMessages(one.id).length, sent().length]).toEqual([2, 1]);
    // The same words under another name are said once more.
    await page("p2", one.id);
    expect(listMessages(one.id)).toHaveLength(4);
  });

  it("writes the answer down as it comes in", async () => {
    const { id, session, begin } = await talk("Is everything OK?");
    expect(getConversation(id)).toMatchObject({ title: "Is everything OK?", source: "chat" });
    begin();
    say(session, "message.delta", { text: "\n\nYes, " });
    say(session, "message.delta", { text: "all good." });
    expect(getPresence().presence).toBe("thinking");
    say(session, "message.complete", { outcome: "completed", text: "Yes, all good." });
    expect(last(id)).toMatchObject({ role: "assistant", content: "Yes, all good.", status: "done", model: "Test brain" });
    expect(getPresence().presence).toBe("ready");
  });

  it("says itself that nothing was done, if the last change was turned down, whatever the model claims", async () => {
    const said = async (...calls: Partial<Step>[]) => {
      const { id, session, begin } = await talk(`Put a page online, please. ${calls.length}`);
      begin();
      for (const [nr, call] of calls.entries()) {
        const input = { name: `page ${nr}` };
        say(session, "tool.start", { tool_id: `t${nr}`, name: "mcp__switchyard__publish_page", args: input });
        (await placeOfCall("publish_page", input)).onStep!({ id: "x", title: "It", state: "done", startedAt: 1, ms: 1, ...call });
      }
      say(session, "message.complete", { outcome: "completed", text: "The page is online!" });
      return last(id);
    };
    const down = { state: "failed", undone: "Putting “party” online" } as const;
    expect(await said(down)).toMatchObject({ status: "done", content: "The page is online!", problem: "Not done: putting “party” online. Nothing was changed by it." });
    // It looked again afterwards, which changes nothing about that.
    expect((await said(down, {})).problem).toMatch(/^Not done/);
    expect((await said(down, { undone: false })).problem ?? null).toBeNull();
    expect((await said({ undone: false }, down)).problem).toMatch(/^Not done/);
  });

  it("asks for short sentences when it will be read aloud, without showing that", async () => {
    const { id } = await talk("What time is it?", null, "voice");
    expect(sent()[0].text).toMatch(/^What time is it\?\n\n\[Spoken\./);
    expect(listMessages(id)[0].content).toBe("What time is it?");
  });

  it("shows it the pictures of a message, if its brain can see", async () => {
    const question = "What is this?\n[Added file: cake.jpg]\n[Added file: bill.pdf]";
    await answered(question);
    expect(sent()[0]).toMatchObject({ text: question });
    expect(sent()[0]).not.toHaveProperty("pictures");
    expect(shown.asked).toEqual([]);
    brain.now = { label: "Test brain", local: true, vision: true };
    const { id, session, begin } = await talk(question, null, "voice");
    expect(sent()[1]).toMatchObject({ pictures: ["small cake.jpg"] });
    expect(sent()[1].text).toMatch(/^What is this\?\n\[Added file: cake\.jpg\]/);
    begin();
    completes(session);
    await answered("And now?", id);
    expect(sent()[2]).not.toHaveProperty("pictures");
    // What Switchyard says itself never shows anything, whatever a log line in it looks like.
    await tell(id, "The shop says:\n[Added file: cake.jpg]");
    await settled();
    expect(sent()[3]).not.toHaveProperty("pictures");
    expect(shown.asked).toEqual([["cake.jpg", "bill.pdf"]]);
  });

  it("keeps whatever is said while it answers for later, and answers that on its own", async () => {
    const one = await talk("One");
    one.begin();
    for (const source of ["chat", "voice", "voice"] as const) await ask({ conversationId: one.id, text: `By ${source}`, source });
    await settled();
    // It would take together what waits in its own queue.
    expect(sent()).toHaveLength(1);
    say(one.session, "message.delta", { text: "Answer 1" });
    completes(one.session);
    for (const n of [2, 3, 4]) {
      await settled();
      expect(sent()).toHaveLength(n);
      beginsWithLast();
      say(one.session, "message.delta", { text: `Answer ${n}` });
      completes(one.session);
    }
    expect(listMessages(one.id).filter(({ role }) => role === "assistant").map(({ content, status }) => [content, status])).toEqual([1, 2, 3, 4].map((n) => [`Answer ${n}`, "done"]));
    expect(getPresence().presence).toBe("ready");
  });

  it("doesn't get the password in what happened, which the owner reads as it was", async () => {
    const event = "“shop” isn't running. It can't be started: shop --login Plum-Cake-7741-tray";
    const id = await report({ title: "“shop” isn't running", event, text: "Something is wrong: “shop” isn't running." });
    await settled();
    beginsWithLast();
    completes(sent()[0].session);
    await answered("And now?", id);
    engine.gone.add(sent()[0].session);
    engine.watched.clear();
    await talk("Still nothing?", id);
    const read = sent().map(({ text }) => text);
    expect(read).toHaveLength(3);
    // The first time there was nothing that it could have forgotten.
    for (const text of [read[0], read[2]]) expect(text).toMatch(/^\[Switchyard says this, not the owner\]\nThis conversation so far:\nWhat happened: “shop” isn't running/);
    expect(read[2]).toContain("What happened: “shop” isn't running. It can't be started: shop --login ***\n");
    expect(read.join("\n")).not.toContain("Plum");
    expect(listMessages(id!)[0].content).toBe(event);
  });

  it("starts again under the same conversation when the engine has forgotten it", async () => {
    const first = await talk("One");
    first.begin();
    say(first.session, "message.complete", { outcome: "completed", text: "Hi" });
    engine.watched.clear();
    engine.gone.add(first.session);
    const second = await talk("Two", first.id);
    expect(second.session).not.toBe(first.session);
    expect(second.id).toBe(first.id);
    // It hears once what was said before, and the page doesn't show that.
    expect(sent()[1].text).toMatch(/not the owner[^]*\nOwner: One\nYou: Hi\n[^]*\nTwo$/);
    expect(sent()[1].text.match(/Two/g)).toHaveLength(1);
    expect(listMessages(first.id).map(({ content }) => content)).toEqual(["One", "Hi", "Two", ""]);
    second.begin();
    say(second.session, "message.complete", { outcome: "completed", text: "Hi again" });
    await talk("Three", first.id);
    expect(sent()[2].text).toBe("Three");
  });

  it("hears that something was stopped, and not that it still has to be done", async () => {
    engine.awake = false;
    const { id } = await ask({ conversationId: null, text: "Delete the shop", source: "chat" });
    await stopAnswer(id);
    engine.awake = true;
    const { session, begin } = await talk("What time is it?", id);
    expect(sent()).toHaveLength(1);
    expect(sent()[0].text).toMatch(/\nOwner: Delete the shop\nYou: \(The owner stopped this\. Don't go on with it\.\)\n[^]*\nWhat time is it\?$/);
    begin();
    say(session, "message.delta", { text: "It is t" });
    await stopAnswer(id);
    engine.watched.clear();
    engine.gone.add(session);
    await talk("And now?", id);
    expect(sent()[1].text).toContain("\nYou: It is t (The owner stopped this. Don't go on with it.)\n");
  });

  it("reminds it of the newest part of a long conversation", async () => {
    const { id, session } = await answered("The very first question");
    for (let n = 1; n <= 30; n++) addMessage({ conversationId: id, role: n % 2 ? "assistant" : "owner", content: `${n}. ${"x".repeat(900)}` });
    engine.watched.clear();
    engine.gone.add(session);
    await tell(id, "The shop is down.");
    await settled();
    const { text } = sent().at(-1)!;
    expect(text.length).toBeLessThan(14_000);
    expect(text).not.toContain("The very first question");
    expect(text).toContain("Owner: 30. xxx");
    expect(text).toMatch(/The shop is down\.$/);
  });

  it("doesn't look busy for ever after a question that the engine couldn't take", async () => {
    const { EngineError } = await import("./link");
    let refuses: (error: Error) => void = () => {};
    engine.slow = new Promise((_resolve, reject) => { refuses = reject; });
    const { id } = await talk("Hello");
    refuses(new EngineError("storage_unavailable", 4001));
    await settled();
    expect(last(id)).toMatchObject({ status: "failed", problem: "It couldn't hear you. Try again." });
    expect(getPresence().presence).toBe("ready");
  });

  it("says why it couldn't be asked", async () => {
    engine.awake = false;
    const { id } = await ask({ conversationId: null, text: "Hello", source: "chat" });
    await settled();
    expect(last(id)).toMatchObject({ status: "failed", problem: "It doesn't wake up." });
  });

  it("says what is wrong with the brain, and with an empty answer", async () => {
    const one = await talk();
    one.begin();
    say(one.session, "message.complete", { outcome: "failed", error_surface: { code: "billing" } });
    expect(last(one.id)).toMatchObject({ status: "failed", problem: expect.stringMatching(/\w+ .*\./) });
    brain.problem = "OpenAI doesn't accept the key anymore.";
    const two = await talk();
    two.begin();
    say(two.session, "message.complete", { outcome: "failed" });
    expect(last(two.id).problem).toBe("OpenAI doesn't accept the key anymore.");
    const three = await talk();
    three.begin();
    say(three.session, "message.complete", { outcome: "completed", text: "" });
    expect(last(three.id)).toMatchObject({ status: "failed", problem: expect.stringContaining("no answer") });
    // After some tries the engine writes one of its own.
    const four = await talk();
    four.begin();
    say(four.session, "message.complete", { outcome: "completed", failure_reason: "empty_response", text: "No reply: the model gave nothing" });
    expect(last(four.id)).toMatchObject({ status: "failed", content: "", problem: expect.stringContaining("no answer") });
  });
});

describe("steps", () => {
  it("shows what it does with its own computer, and keeps the commands", async () => {
    const { id, session, begin } = await talk();
    begin();
    say(session, "tool.start", { tool_id: "t1", name: "terminal", args: { command: "ls" } });
    expect(steps(id)).toEqual([expect.objectContaining({ id: "t1", state: "running" })]);
    expect(getPresence().presence).toBe("working");
    say(session, "tool.complete", { tool_id: "t1", name: "terminal", args: { command: "ls" }, result: JSON.stringify({ output: "notes.txt", exit_code: 0 }) });
    expect(steps(id)[0].state).toBe("done");
    expect(terminalLines().at(-1)).toMatchObject({ command: "ls", output: "notes.txt", ok: true });
  });

  it("lets pages know when it has learned something", async () => {
    const { session, begin } = await talk();
    begin();
    say(session, "tool.complete", { tool_id: "t1", name: "memory", args: { action: "add", content: "Sam likes tea." }, result: "{}" });
    expect(heard).toContainEqual({ type: "settings", area: "memory" });
  });
});

describe("its helpers", () => {
  const goal = "Compare three photo apps";
  const helper = (session: string, id: string, type: string, more: object = {}) => say(session, `subagent.${type}`, { subagent_id: id, goal, delegation_id: "d1", task_index: Number(id.slice(1)) - 1, ...more });
  /** Two are sent out, and the answer to the owner is written. */
  async function sentOut() {
    const one = await talk();
    one.begin();
    say(one.session, "tool.start", { tool_id: "t1", name: "delegate_task", args: { tasks: [{ goal }, { goal: "Look how much room is left" }] } });
    helper(one.session, "h1", "spawn_requested");
    helper(one.session, "h1", "start");
    helper(one.session, "h2", "start", { goal: "Look how much room is left" });
    say(one.session, "tool.complete", { tool_id: "t1", name: "delegate_task", args: { tasks: [{ goal }, { goal: "Look how much room is left" }] }, result: "{}" });
    say(one.session, "message.complete", { outcome: "completed", text: "Two helpers are on it." });
    return one;
  }
  const lines = (id: string) => steps(id).map(({ title, state }) => `${state}: ${title}`);

  it("are shown until they are back, also after the answer is written", async () => {
    const { id, session } = await sentOut();
    expect(last(id)).toMatchObject({ status: "done", content: "Two helpers are on it.", steps: [{ id: "h1", state: "running", helper: "h1" }, { id: "h2", state: "running", helper: "h2" }] });
    expect(lines(id)).toEqual([`running: A helper is on it: ${goal}`, "running: A helper is on it: Look how much room is left"]);
    expect(getPresence().presence).toBe("working");

    helper(session, "h1", "tool", { tool_name: "web_search", tool_preview: "photo apps" });
    helper(session, "h1", "tool", { tool_name: "terminal", tool_preview: "df -h" });
    expect(steps(id)[0]).toMatchObject({ state: "running", detail: "Searched the web for “photo apps”\nRan “df -h” in its own computer" });
    helper(session, "h1", "complete", { status: "completed", summary: "Immich fits best." });
    helper(session, "h2", "complete", { goal: "Look how much room is left", status: "timeout" });
    expect(lines(id)).toEqual([`done: A helper finished: ${goal}`, "failed: A helper didn't get to the end: Look how much room is left"]);
    expect(steps(id)[0].detail).toBe("Searched the web for “photo apps”\nRan “df -h” in its own computer\n\nImmich fits best.");
    expect(getPresence().presence).toBe("ready");
  });

  it("come back without a question, and it tells the owner", async () => {
    const { id, session } = await sentOut();
    helper(session, "h1", "complete", { status: "completed" });
    comesBack(session);
    say(session, "message.delta", { text: "Immich fits best." });
    say(session, "message.complete", { outcome: "completed" });
    expect(listMessages(id).filter(({ role }) => role === "assistant").map(({ content }) => content)).toEqual(["Two helpers are on it.", "Immich fits best."]);
  });

  it("does not let a background helper operate a connected computer", async () => {
    const { session } = await sentOut();
    helper(session, "h1", "tool", { tool_name: "mcp__switchyard__computer_use" });
    const place = await placeOfCall("computer_use", { action: "observe" });
    expect(place.signal.aborted).toBe(true);
    expect(place.conversationId).toBeUndefined();
  });

  it("releases desktop access if a helper joins the active turn", async () => {
    const chat = await talk("Read the desktop");
    chat.begin();
    const task = desktopTurn(chat.id)!;
    helper(chat.session, "h1", "start");
    expect(task.signal.aborted).toBe(true);
    expect(desktopTurn(chat.id)).toBeNull();
  });

  it("show their questions in the conversation that sent them, whoever else has helpers out", async () => {
    const one = await sentOut();
    const two = await sentOut();
    helper(two.session, "h1", "tool", { tool_name: "mcp__switchyard__delete_app", tool_preview: "old-shop" });
    const place = await placeOfCall("delete_app", { app: "old-shop" });
    expect(place.conversationId).toBe(two.id);
    place.onStep!({ id: "x", title: "Delete old-shop", state: "waiting", startedAt: 1, ms: null, approvalId: "ok1" });
    expect(getPresence().presence).toBe("waiting");
    expect(steps(two.id).at(-1)).toMatchObject({ title: "Delete old-shop", state: "waiting", approvalId: "ok1", ours: true, helper: "h1" });
    place.onStep!({ id: "x", title: "Deleted old-shop", state: "done", startedAt: 1, ms: 5 });
    expect(lines(two.id).slice(2)).toEqual(["done: Deleted old-shop"]);
    expect(lines(one.id)).toHaveLength(2);
    // The same tool once more is another step.
    helper(two.session, "h2", "tool", { tool_name: "mcp__switchyard__delete_app", tool_preview: "shop" });
    (await placeOfCall("delete_app", { app: "shop" })).onStep!({ id: "y", title: "Delete shop", state: "waiting", startedAt: 1, ms: null });
    expect(lines(two.id).slice(2)).toEqual(["done: Deleted old-shop", "waiting: Delete shop"]);
  });

  it("show their questions even when the engine didn't announce the call", async () => {
    const { id } = await sentOut();
    const lookup = vi.spyOn(registry, "findTool").mockResolvedValue({
      name: "list_apps", title: "List", description: "", input: { type: "object", properties: {} },
      risk: "look", doing: () => "Looking", run: vi.fn(),
    });
    const place = await placeOfCall("list_apps", {});
    lookup.mockRestore();
    expect(place.conversationId).toBe(id);
    place.onStep!({ id: "x", title: "Looked at your apps", state: "done", startedAt: 1, ms: 5 });
    expect(lines(id).at(-1)).toBe("done: Looked at your apps");
  });

  it("can be stopped, one of them or all", async () => {
    const { id, session } = await sentOut();
    engine.calls = [];
    await stopHelper(id, "h1");
    expect(engine.calls).toEqual([{ method: "subagent.interrupt", params: { session_id: session, subagent_id: "h1" } }]);
    expect(lines(id)).toEqual([`failed: A helper was stopped: ${goal}`, "running: A helper is on it: Look how much room is left"]);
    // The engine says it, too, and knows no better.
    helper(session, "h1", "complete", { status: "interrupted" });
    expect(lines(id)[0]).toBe(`failed: A helper was stopped: ${goal}`);
    await stopHelper(id, "h9");
    await stopAnswer(id);
    expect(engine.calls.slice(1)).toEqual([{ method: "quiet", params: { session, names: [] } }]);
    expect(lines(id)[1]).toBe("failed: A helper was stopped: Look how much room is left");
    expect(getPresence().presence).toBe("ready");
  });

  it("don't start it again after everything was stopped", async () => {
    const { id, session } = await sentOut();
    engine.jobs = ["d1"];
    await stopAnswer(id);
    for (const one of ["h1", "h2"]) helper(session, one, "complete", { status: "interrupted" });
    const all = () => listMessages(id).filter(({ role }) => role === "assistant").length;
    comesBack(session);
    say(session, "message.delta", { text: "Then I'll do it myself." });
    await settled();
    expect(all()).toBe(1);
    expect(engine.calls.at(-1)).toEqual({ method: "prompt.cancel", params: { session_id: session, admission_ids: [`a-${JSON.stringify(["async_delegation", "d1", ""])}`] } });
    say(session, "message.complete", { outcome: "cancelled" });
    // Also not when Switchyard is restarted before that comes.
    restarted();
    await settled();
    comesBack(session);
    expect(all()).toBe(1);
    // What it sends out later is another matter.
    comesBack(session, "d2");
    expect(all()).toBe(2);
  });

  it("aren't waited for when their end was missed", async () => {
    const { id, session } = await sentOut();
    helper(session, "h3", "start", { goal: "Water the plants" });
    engine.replies["subagent.list"] = { subagents: [{ subagent_id: "h2" }], outcomes: [{ delegation_id: "d1", task_index: 0, status: "completed" }] };
    say(session, "snapshot", { running: false, pending: [], messages: [], execution_generation: 7 });
    await settled();
    expect(lines(id)).toEqual([`done: A helper finished: ${goal}`, "running: A helper is on it: Look how much room is left", "failed: A helper didn't get to the end: Water the plants"]);
  });

  it("don't seem to run for ever after Switchyard was restarted, but go on if they do", async () => {
    const { id, session } = await sentOut();
    helper(session, "h1", "tool", { tool_name: "mcp__switchyard__list_apps" });
    (await placeOfCall("list_apps", {})).onStep!({ id: "x", title: "Looking at your apps", state: "running", startedAt: 1, ms: null });
    restarted();
    expect(last(id).steps).toMatchObject([
      { state: "failed", title: `Switchyard was restarted while a helper was on it: ${goal}` },
      { state: "failed", title: "Switchyard was restarted while a helper was on it: Look how much room is left" },
      { state: "failed", title: "Looking at your apps", detail: "Cut off: Switchyard was restarted" },
    ]);
    await settled();
    expect(engine.watched).toContain(session);
    engine.replies["subagent.list"] = { subagents: [{ subagent_id: "h2", goal: "Look how much room is left" }], outcomes: [] };
    say(session, "snapshot", { running: false, pending: [], messages: [], execution_generation: 7 });
    await settled();
    expect(lines(id).slice(0, 2)).toEqual([`failed: Switchyard was restarted while a helper was on it: ${goal}`, "running: A helper is on it: Look how much room is left"]);
    expect(last(id).steps[1].ms).toBeNull();
    helper(session, "h2", "complete", { status: "completed" });
    expect(last(id).steps[1]).toMatchObject({ state: "done", title: "A helper finished: Look how much room is left" });
    expect(getPresence().presence).toBe("ready");
  });

  it("aren't lost for the page when the engine names one that nobody has seen", async () => {
    const { id, session, begin } = await talk();
    begin();
    say(session, "message.complete", { outcome: "completed", text: "Hi" });
    helper(session, "h7", "complete", { status: "completed" });
    expect(last(id).steps).toEqual([]);
    helper(session, "h7", "start", { goal: "Water the plants" });
    expect(last(id).steps).toMatchObject([{ id: "h7", helper: "h7", state: "running" }]);
  });
});

describe("which conversation a tool call belongs to", () => {
  it("tells two conversations apart by what they asked for, whatever order the words are in", async () => {
    const one = await talk("One");
    const two = await talk("Two");
    one.begin();
    two.begin();
    say(one.session, "tool.start", { tool_id: "a", name: "mcp__switchyard__read_logs", args: { app: "shop", lines: 5 } });
    say(two.session, "tool.start", { tool_id: "b", name: "mcp__switchyard__read_logs", args: { app: "news" } });
    const place = await placeOfCall("read_logs", { app: "news" });
    expect(place.conversationId).toBe(two.id);
    place.onStep!({ id: "x", title: "Read the log of news", state: "done", startedAt: 1, ms: 1 });
    expect(steps(two.id).slice(-1)).toEqual([expect.objectContaining({ id: "b", title: "Read the log of news", state: "done" })]);
    expect((await placeOfCall("read_logs", { lines: 5, app: "shop" })).conversationId).toBe(one.id);
  });

  it("allows a connected computer only on a direct request, even when an event reuses the same chat", async () => {
    const { id, begin, session } = await talk("Read my windows");
    const locate = (tool_id: string) => {
      const args = { action: "observe" };
      say(session, "tool.start", { tool_id, name: "mcp__switchyard__computer_use", args });
      return placeOfCall("computer_use", args);
    };
    begin();
    expect((await locate("direct")).conversationId).toBe(id);
    const task = desktopTurn(id)!;
    completes(session);
    expect(task.signal.aborted).toBe(true);
    await tell(id, "A scheduled check finished.");
    await settled();
    beginsWithLast();
    expect(desktopTurn(id)).toBeNull();
    const place = await locate("event");
    expect(place.signal.aborted).toBe(true);
    expect(place.conversationId).toBeUndefined();
  });

  it("pins the provider at submission even if another brain with the same display label is selected before the first call", async () => {
    brain.now = { id: "openai", model: "shared", label: "Test brain" };
    const one = await talk("Read the desktop");
    brain.now = { id: "openrouter", model: "shared", label: "Test brain" };
    one.begin();
    expect(desktopTurn(one.id)?.model).toBe(JSON.stringify(["openai", null, "shared"]));
    completes(one.session);
    const next = await talk("Read the desktop again", one.id);
    next.begin();
    expect(desktopTurn(one.id)?.model).toBe(JSON.stringify(["openrouter", null, "shared"]));
  });

  it("Escape cancels just the owning request and never the next one in the same chat", async () => {
    const one = await talk("Read my windows");
    expect(desktopTurn(one.id)).toBeNull();
    one.begin();
    const other = await talk("Do something else");
    other.begin();
    const task = desktopTurn(one.id)!;
    expect(task.id).toBe(one.question);
    await ask({ conversationId: one.id, text: "My next request", source: "chat" });
    task.cancel();
    expect(task.signal.aborted).toBe(true);
    await settled();
    expect(engine.calls.filter(({ method }) => method === "prompt.cancel")).toEqual([
      { method: "prompt.cancel", params: { session_id: one.session, input_ids: [one.question] } },
    ]);
    expect(desktopTurn(other.id)?.id).toBe(other.question);
    beginsWithLast();
    const next = desktopTurn(one.id)!;
    expect(next.id).not.toBe(task.id);
    task.cancel();
    expect(next.signal.aborted).toBe(false);
    await stopAnswer(one.id);
    expect(next.signal.aborted).toBe(true);
    const remaining = desktopTurn(other.id)!;
    forgetTalk();
    expect(remaining.signal.aborted).toBe(true);
  });

  it("knows whether the owner only wants an answer there", async () => {
    const asked = async (text: string, name: string) => {
      const { session, begin } = await talk(text);
      begin();
      say(session, "tool.start", { tool_id: "a", name: `mcp__switchyard__${name}`, args: { app: text } });
      return (await placeOfCall(name, { app: text })).onlyAsked;
    };
    expect(await asked("Are my pictures gone if I stop it?", "app_power")).toBe(true);
    expect(await asked("Stop it.", "app_power")).toBe(false);
    expect(await asked("What is in my letters?", "ask_for_access")).toBe(false);
  });

  it("isn't known when everything is over. Then nothing may be changed any more", async () => {
    const over = async () => (await placeOfCall("delete_app", { app: "shop" })).signal?.aborted ?? false;
    const { id, session } = await answered();
    expect(await over()).toBe(true);
    // Something is stopped while its call is on its way through the door, and elsewhere something goes on.
    (await talk("Hello")).begin();
    (await talk("Delete the shop", id)).begin();
    say(session, "tool.start", { tool_id: "a", name: "mcp__switchyard__delete_app", args: { app: "shop" } });
    const { signal } = await placeOfCall("delete_app", { app: "shop" });
    expect(signal!.aborted).toBe(false);
    await stopAnswer(id);
    expect(signal!.aborted).toBe(true);
    expect(await over()).toBe(true);
  });

  it("waits a moment for the announcement", async () => {
    const { id, session, begin } = await talk();
    begin();
    const place = placeOfCall("list_apps", {});
    setTimeout(() => say(session, "tool.start", { tool_id: "a", name: "mcp__switchyard__list_apps", args: {} }), 60);
    expect((await place).conversationId).toBe(id);
  });

  describe("when the gateway receives a call seconds before tool.start", () => {
    // newId keeps a process-wide monotonic clock. Stay behind wall time so
    // these simulated delays cannot move IDs in subsequent tests into the future.
    const startClock = () => vi.useFakeTimers({ now: Date.now() - 60_000 });
    const execute = vi.fn();
    const door = async (place: Awaited<ReturnType<typeof placeOfCall>>) => callTool("home_door", { room: "Studio" }, {
      actor: { kind: "assistant", name: "Test assistant", conversationId: place.conversationId },
      onStep: place.onStep, signal: place.signal,
    });
    beforeEach(() => {
      execute.mockReset();
      vi.spyOn(dokploy, "withSystemSession").mockImplementation(work => work());
      vi.spyOn(registry, "findTool").mockImplementation(async (name) => ({
        name, title: name, description: "", input: { type: "object", properties: { room: { type: "string", description: "Room" } } },
        risk: name === "home_door" ? "danger" : "look", doing: () => "Looking", run: execute,
        plan: async () => ({ risk: "danger", final: true, title: "Lock Studio", lines: ["Lock Studio"] }),
      }));
    });
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

    it.each([
      { name: "app_numbers", args: { app: "Cedar" }, delay: 4_000 },
      { name: "home_devices", args: { room: "Studio" }, delay: 11_000 },
    ])("attaches $name to its original chat and shows the real result", async ({ name, args, delay }) => {
      const other = await talk("Another request");
      const one = await talk("Look here");
      other.begin();
      one.begin();
      startClock();
      say(other.session, "tool.start", { tool_id: "other", name: "mcp__switchyard__" + name, args: { app: "Other" } });
      const pending = placeOfCall(name, args);
      await vi.advanceTimersByTimeAsync(delay);
      say(one.session, "tool.start", { tool_id: "right", name: "mcp__switchyard__" + name, args });
      await vi.advanceTimersByTimeAsync(80);
      const place = await pending;
      expect(place.conversationId).toBe(one.id);
      place.onStep!({ id: "gateway", title: "Read completed", state: "done", startedAt: Date.now(), ms: 10 });
      say(one.session, "tool.complete", { tool_id: "right", name: "mcp__switchyard__" + name });
      expect(steps(one.id)).toMatchObject([{ id: "right", title: "Read completed", state: "done" }]);
      expect((await placeOfCall(name, { app: "Other" })).conversationId).toBe(other.id);
    });

    it("leaves a pair of indistinguishable pending reads unassigned", async () => {
      const chats = [await talk("First"), await talk("Second")];
      chats.forEach(chat => chat.begin());
      startClock();
      const pending = chats.map(() => placeOfCall("list_apps", {}));
      await vi.advanceTimersByTimeAsync(2_000);
      for (const chat of chats) say(chat.session, "tool.start", { tool_id: chat.id, name: "mcp__switchyard__list_apps", args: {} });
      await vi.advanceTimersByTimeAsync(16_000);
      for (const place of await Promise.all(pending)) {
        expect(place.conversationId).toBeUndefined();
        expect(place.onStep).toBeUndefined();
      }
    });

    it("does not borrow a matching announcement from a chat opened after the read", async () => {
      (await talk("First")).begin();
      startClock();
      const pending = placeOfCall("list_apps", {});
      await vi.advanceTimersByTimeAsync(1_500);
      const next = talk("Second");
      await vi.advanceTimersByTimeAsync(40);
      const other = await next;
      other.begin();
      say(other.session, "tool.start", { tool_id: "new", name: "mcp__switchyard__list_apps", args: {} });
      await vi.advanceTimersByTimeAsync(16_000);
      expect((await pending).conversationId).toBeUndefined();
      expect((await placeOfCall("list_apps", {})).conversationId).toBe(other.id);
    });

    it("withdraws a late lock approval from the right chat on Stop", async () => {
      const chat = await talk("Lock Studio");
      chat.begin();
      startClock();
      const pending = placeOfCall("home_door", { room: "Studio" });
      await vi.advanceTimersByTimeAsync(5_000);
      say(chat.session, "tool.start", { tool_id: "lock", name: "mcp__switchyard__home_door", args: { room: "Studio" } });
      await vi.advanceTimersByTimeAsync(80);
      const request = door(await pending);
      await vi.advanceTimersByTimeAsync(1);
      const [approval] = listApprovals("waiting");
      expect(approval.actor.conversationId).toBe(chat.id);
      expect(steps(chat.id)).toMatchObject([{ id: "lock", approvalId: approval.id, state: "waiting" }]);
      await stopAnswer(chat.id);
      await request;
      expect(listApprovals("waiting")).toEqual([]);
      expect(listApprovals()[0].status).toBe("expired");
      expect(execute).not.toHaveBeenCalled();
    });

    it("never creates an orphan if the call is still in flight on Stop", async () => {
      const chat = await talk();
      chat.begin();
      startClock();
      const read = placeOfCall("home_devices", { room: "Studio" });
      const change = placeOfCall("home_door", { room: "Studio" });
      await vi.advanceTimersByTimeAsync(1_500);
      await stopAnswer(chat.id);
      await vi.advanceTimersByTimeAsync(80);
      expect((await read).signal.aborted).toBe(true);
      expect((await door(await change)).ok).toBe(false);
      expect(listApprovals()).toEqual([]);
      expect(execute).not.toHaveBeenCalled();
    });

    it("does not assign an unannounced change to another chat using the same tool", async () => {
      const other = await talk("Lock Hall");
      other.begin();
      startClock();
      say(other.session, "tool.start", { tool_id: "hall", name: "mcp__switchyard__home_door", args: { room: "Hall" } });
      const pending = placeOfCall("home_door", { room: "Studio" });
      await vi.advanceTimersByTimeAsync(16_000);
      expect((await door(await pending)).ok).toBe(false);
      expect(listApprovals()).toEqual([]);
      expect(execute).not.toHaveBeenCalled();
      expect((await placeOfCall("home_door", { room: "Hall" })).conversationId).toBe(other.id);
    });
  });
});

describe("where something goes on", () => {
  it("is known as long as it is only one conversation, with its helpers", async () => {
    expect(onlyBusy()).toBeNull();
    const one = await talk("Build a page");
    one.begin();
    expect(onlyBusy()).toBe(one.id);
    const two = await talk("What time is it?");
    two.begin();
    expect(onlyBusy()).toBeNull();
    say(two.session, "message.complete", { outcome: "completed", text: "Noon." });
    expect(onlyBusy()).toBe(one.id);
    say(one.session, "subagent.start", { subagent_id: "sa-1", goal: "Look for a picture", place: "call_1/0" });
    say(one.session, "message.complete", { outcome: "completed", text: "A helper looks." });
    expect(onlyBusy()).toBe(one.id);
  });
});

describe("stopping", () => {
  it("stops what runs and what waits, and hears nothing of it any more", async () => {
    const { id, session, question, begin } = await talk("One");
    begin();
    say(session, "message.delta", { text: "Half an" });
    await ask({ conversationId: id, text: "Two", source: "chat" });
    await stopAnswer(id);
    await settled();
    expect(listMessages(id).filter(({ role }) => role === "assistant").map(({ status, content }) => [status, content])).toEqual([["stopped", "Half an"], ["stopped", ""]]);
    expect(engine.calls.slice(1)).toEqual([{ method: "quiet", params: { session, names: [question] } }]);
    say(session, "message.delta", { text: " answer" });
    expect(listMessages(id)[1].content).toBe("Half an");
    expect(getPresence().presence).toBe("ready");
  });

  it("never sends what was stopped while it was still waking up", async () => {
    let awake = () => {};
    engine.waking = new Promise((resolve) => { awake = resolve; });
    const { id } = await ask({ conversationId: null, text: "Delete the shop", source: "chat" });
    expect(isAnswering()).toBe(true);
    await stopAnswer(id);
    expect(last(id)).toMatchObject({ role: "assistant", status: "stopped" });
    awake();
    await settled();
    expect(sent()).toEqual([]);
    expect(isAnswering()).toBe(false);
  });

  it("takes back what is just on its way", async () => {
    let arrive = () => {};
    engine.slow = new Promise((resolve) => { arrive = resolve; });
    const { id, session, question } = await talk("Delete the shop");
    await stopAnswer(id);
    expect(engine.calls.slice(1)).toEqual([{ method: "quiet", params: { session, names: [question] } }]);
    arrive();
    await settled();
    expect(last(id)).toMatchObject({ role: "assistant", status: "stopped" });
    expect(engine.calls).toHaveLength(2);
  });

  it("counts from the click, also without a line to the engine and after a restart", async () => {
    const { id, session, question, begin } = await talk("Delete the shop");
    begin();
    engine.waking = new Promise(() => {});
    await stopAnswer(id);
    expect(last(id)).toMatchObject({ role: "assistant", status: "stopped" });
    // This is asked after the click, so it isn't meant.
    await ask({ conversationId: id, text: "What is left of it?", source: "chat" });
    let back = () => {};
    engine.waking = new Promise((resolve) => { back = resolve; });
    restarted();
    await settled();
    expect(engine.calls).toHaveLength(1);
    engine.waking = null;
    back();
    await settled();
    // The stop comes before anything else.
    expect(engine.calls.map(({ method }) => method)).toEqual(["send", "quiet", "send"]);
    expect(engine.calls[1].params).toEqual({ session, names: [] });
    // And once it was heard, it is over.
    beginsWithLast();
    completes(session, "All of it");
    restarted();
    await settled();
    expect(engine.calls).toHaveLength(3);
    begins(session, question);
    say(session, "message.delta", { text: "Now I delete" });
    expect(listMessages(id).map(({ content }) => content)).toEqual(["Delete the shop", "", "What is left of it?", "All of it"]);
  });

  it("lets nothing new out until the engine has stopped", async () => {
    let end = () => {};
    engine.ending = new Promise((resolve) => { end = resolve; });
    const { id, session, begin } = await talk("Delete the shop");
    begin();
    const stopped = stopAnswer(id);
    await ask({ conversationId: id, text: "Say hello", source: "chat" });
    await settled();
    say(session, "message.delta", { text: "Now I delete" });
    expect(sent()).toHaveLength(1);
    expect(isAnswering(id)).toBe(true);
    end();
    await stopped;
    await settled();
    expect(sent().map(({ text }) => text)).toEqual(["Delete the shop", "Say hello"]);
    expect(last(id)).toMatchObject({ content: "", status: "streaming" });
  });

  it("only writes down what comes of something that was begun before", async () => {
    const { id } = await answered("Install the big one");
    const since = Date.now();
    const outcome = { event: "It is installed.", text: "It is installed. Go on." };
    await stopAnswer(id);
    await cameBack(id, since, outcome);
    await settled();
    expect(sent()).toHaveLength(1);
    expect(last(id)).toMatchObject({ role: "event", content: "It is installed." });
    // What is begun later is another matter, also in the same conversation.
    await answered("Install the small one", id);
    await cameBack(id, Date.now() + 1, outcome);
    await settled();
    expect(sent().at(-1)!.text).toContain("Go on.");
    expect(listMessages(id).filter(({ role }) => role === "event")).toHaveLength(1);
  });
});

describe("on a full disk", () => {
  const isFull = (on: boolean) => db().exec(on ? "CREATE TEMP TRIGGER full BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END" : "DROP TRIGGER full");
  beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true }); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("still stops what fills it", async () => {
    const { id, session, question, begin } = await talk("Get a very big film");
    begin();
    say(session, "message.delta", { text: "It is on its w" });
    isFull(true);
    await stopAnswer(id);
    expect(engine.calls).toContainEqual({ method: "quiet", params: { session, names: [question] } });
    expect(heard).toContainEqual({ type: "message", message: expect.objectContaining({ role: "assistant", content: "It is on its w", status: "stopped" }) });
    expect(getPresence().presence).toBe("ready");
    isFull(false);
    await answered("Is there room again?", id);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(listMessages(id).filter(({ role }) => role === "assistant").map(({ content, status }) => [content, status])).toEqual([["It is on its w", "stopped"], ["Hi", "done"]]);
  });

  it("asks what stands there without an answer when it is sent again, and doesn't write it down twice", async () => {
    const page = () => ask({ conversationId: null, text: "Make room", source: "chat", name: "p1" });
    db().exec("CREATE TEMP TRIGGER full BEFORE INSERT ON messages WHEN NEW.role = 'assistant' BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END");
    await expect(page()).rejects.toThrow("disk is full");
    isFull(false);
    const { id } = await page();
    await settled();
    expect(listMessages(id).map(({ role, content }) => [role, content])).toEqual([["owner", "Make room"], ["assistant", ""]]);
    expect(sent()).toHaveLength(1);
    expect((await page()).id).toBe(id);
    expect(listMessages(id)).toHaveLength(2);
  });

  it("brings an answer to its end, and saves it when there is room again", async () => {
    const { id, session, begin } = await talk();
    begin();
    isFull(true);
    say(session, "message.delta", { text: "All good." });
    completes(session, "All good.");
    expect(heard).toContainEqual({ type: "message", message: expect.objectContaining({ content: "All good.", status: "done" }) });
    expect(isAnswering(id)).toBe(false);
    isFull(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(db().prepare("SELECT content, status FROM messages WHERE role = 'assistant'").get()).toEqual({ content: "All good.", status: "done" });
  });
});

describe("a conversation that the owner deletes", () => {
  it("leaves nothing in memory, and nothing more is heard of it", async () => {
    const [mine, other] = [await talk("Where is my letter?"), await talk("Hello")];
    for (const { session, begin } of [mine, other]) {
      begin();
      say(session, "tool.start", { tool_id: `t-${session}`, name: "terminal", args: { command: `cat ${session}.txt` } });
    }
    const stopped = leaveTalk(mine.id);
    deleteConversation(mine.id);
    expect(terminalLines().map(({ command }) => command)).toEqual([`cat ${other.session}.txt`]);
    // Its engine doesn't know it yet, and goes on for a moment. A new question would have no place to be written down.
    say(mine.session, "message.delta", { text: "It is" });
    say(mine.session, "message.start", { display_kind: "delegation", text: "A helper is back" });
    await stopped;
    expect(engine.calls.at(-1)).toEqual({ method: "quiet", params: { session: mine.session, names: [mine.question] } });
    say(other.session, "message.complete", { outcome: "completed", text: "Hi" });
    expect(last(other.id)).toMatchObject({ content: "Hi", status: "done" });
    expect(isAnswering()).toBe(false);
  });

  it("isn't told to the engine any more when it goes while a message waits", async () => {
    let awake = () => {};
    engine.waking = new Promise((resolve) => { awake = resolve; });
    const { id } = await ask({ conversationId: null, text: "Where is my letter?", source: "chat" });
    void leaveTalk(id);
    deleteConversation(id);
    awake();
    await settled();
    expect([sent(), engine.watched.size]).toEqual([[], 0]);
  });
});

describe("after a restart, or when the line was away", () => {
  const snapshot = (session: string, more: { messages?: Note[]; pending?: PendingTurn[] }, missed = false) => say(session, "snapshot", { running: false, pending: [], messages: [], ...more }, { missed });
  const asked = (question: string): Note => ({ role: "user", content: "Hello", display_metadata: { submission_id: question } });
  const cutOff: Note = { role: "assistant", content: "This turn did not complete.", display_kind: "failed_turn", display_metadata: null };

  it("takes the end of an answer from the engine's own notes", async () => {
    const { id, session, question, begin } = await talk();
    begin();
    say(session, "message.delta", { text: "The answ" });
    snapshot(session, { messages: [asked(question), { role: "assistant", content: "The answer is 42." }] });
    expect(last(id)).toMatchObject({ content: "The answer is 42.", status: "done" });
  });

  it("says that an answer was cut off, and keeps what the page has of it", async () => {
    const { id, session, question, begin } = await talk();
    begin();
    say(session, "message.delta", { text: "The answ" });
    // What was running when the engine crashed blocks its queue until somebody lets go of it.
    snapshot(session, { messages: [asked(question), cutOff], pending: [waits(question, { status: "unknown", execution_generation: 1 })] });
    expect(last(id)).toMatchObject({ content: "The answ", status: "stopped", problem: expect.stringContaining("restarted") });
    await settled();
    expect(engine.calls.at(-1)).toEqual({ method: "letGo", params: { session, admission_id: `a-${question}` } });
  });

  it("goes on with an answer that still runs, without saying anything twice", async () => {
    const { id, session, question, begin } = await talk();
    begin();
    say(session, "message.delta", { text: "One two" });
    snapshot(session, { pending: [waits(question, { status: "started", execution_generation: 1 })] });
    say(session, "message.start", { user_submission_id: question }, { admission_id: `a-${question}` });
    say(session, "message.delta", { text: "One two three" });
    completes(session);
    expect(last(id)).toMatchObject({ content: "One two three", status: "done" });
  });

  it("looks up an answer in the end if a part of it went past us", async () => {
    const { id, session, question, begin } = await talk();
    begin();
    say(session, "message.delta", { text: "One" });
    snapshot(session, { pending: [waits(question, { status: "started", execution_generation: 1 })] }, true);
    say(session, "message.delta", { text: " four" });
    engine.replies["session.resume"] = { messages: [asked(question), { role: "assistant", content: "One two three four" }], pending: [] };
    completes(session, "One two three four");
    await settled();
    expect(last(id)).toMatchObject({ content: "One two three four", status: "done" });
    expect(getPresence().presence).toBe("ready");
  });

  it("says a question again whose way was cut off, under the same name", async () => {
    let cut: (error: Error) => void = () => {};
    engine.slow = new Promise((_resolve, reject) => { cut = reject; });
    brain.now = { label: "Test brain", local: true, vision: true };
    const { id, session, question } = await talk("What is this?\n[Added file: cake.jpg]");
    engine.awake = false;
    cut(new Error("connection lost"));
    await settled();
    expect(last(id)).toMatchObject({ status: "streaming" });
    Object.assign(engine, { awake: true, slow: null });
    await vi.waitFor(() => expect(sent()).toHaveLength(2), 2_000);
    expect(sent()[1]).toEqual(sent()[0]);
    expect(sent()[1]).toMatchObject({ session, id: question, pictures: ["small cake.jpg"] });
  });

  it("never does that when the engine has heard it", async () => {
    engine.slow = new Promise(() => {});
    const { id, session, question } = await talk();
    snapshot(session, { pending: [waits(question)] });
    begins(session, question, { user_submission_id: question });
    completes(session, "Yes?");
    await settled();
    expect(last(id)).toMatchObject({ content: "Yes?", status: "done" });
    expect(sent()).toHaveLength(1);
  });

  it("shows what helpers brought while nobody listened, once and at its time", async () => {
    const { id, session, question } = await answered("Compare photo apps");
    const at = Date.now() - 60_000;
    const name = JSON.stringify(["async_delegation", "d1", ""]);
    const messages: Note[] = [
      asked(question), { role: "assistant", content: "Hi" },
      { role: "user", content: "[ASYNC DELEGATION BATCH COMPLETE]", display_kind: "async_delegation_complete", display_metadata: { submission_id: name }, timestamp: at / 1000 },
      { role: "assistant", content: "Immich fits best." },
    ];
    engine.notes[session] = { messages };
    for (let n = 0; n < 2; n++) {
      restarted();
      await settled();
      expect(listMessages(id).filter(({ role }) => role === "assistant").map(({ content, status, createdAt }) => [content, status, createdAt < Date.now() - 50_000]))
        .toEqual([["Immich fits best.", "done", true], ["Hi", "done", false]]);
    }
    // What was stopped then isn't wanted, whenever it ends.
    const other = await answered("Compare film apps");
    engine.jobs = ["d2"];
    await stopAnswer(other.id);
    engine.notes[other.session] = { messages: messages.map((note) => (note.timestamp ? { ...note, display_metadata: { submission_id: name.replace("d1", "d2") }, timestamp: Date.now() / 1000 + 1 } : note)) };
    restarted();
    await settled();
    expect(listMessages(other.id)).toHaveLength(2);
  });

  it("listens first where something is going on, and then to one after the other", async () => {
    const [one, two, open] = [await answered("One"), await answered("Two"), await talk("Three")].map(({ session }) => session);
    const looked = new Set<string>();
    const known: (() => void)[] = [];
    engine.looking = (session) => { looked.add(session); return new Promise((resolve) => { known.push(resolve); }); };
    restarted();
    for (const soFar of [[open], [open, two], [open, two, one]]) {
      await settled();
      expect([...looked]).toEqual(soFar);
      for (const goOn of known.splice(0)) goOn();
    }
  });

  it("says it again when the engine has never heard of it", async () => {
    const { id, session, question } = await talk();
    engine.notes[session] = {};
    restarted();
    await settled();
    expect(sent().map((one) => one.id)).toEqual([question, question]);
    beginsWithLast();
    completes(session, "Yes?");
    expect(last(id)).toMatchObject({ content: "Yes?", status: "done" });
  });

  it("waits a while for an engine that can't be started, but not for ever", async () => {
    const { id } = await talk();
    engine.awake = false;
    restarted();
    await settled();
    expect(last(id).status).toBe("streaming");
    Object.assign((globalThis as { __switchyardEngine?: object }).__switchyardEngine!, { away: Date.now() - 11 * 60_000 });
    restarted();
    await settled();
    expect(last(id)).toMatchObject({ status: "failed", problem: "It doesn't wake up." });
    // Nobody waits for that any more, so it isn't answered when the engine is there again.
    engine.awake = true;
    await vi.waitFor(() => expect(engine.calls.at(-1)!.method).toBe("quiet"));
  });
});

describe("telling it something", () => {
  it("also shows the owner what happened, in a conversation that is there already", async () => {
    const { id, session, begin } = await talk("Build a page");
    begin();
    say(session, "message.complete", { outcome: "completed", text: "Done." });
    await happened(id, { event: "It was stopped.", text: "It was stopped, because it took too much." });
    await settled();
    expect(sent().at(-1)).toMatchObject({ session, event: true, text: "[Switchyard says this, not the owner]\nIt was stopped, because it took too much." });
    expect(listMessages(id).slice(-2).map(({ role, content }) => [role, content])).toEqual([["event", "It was stopped."], ["assistant", ""]]);
  });

  it("brings an answer that nobody asked for, without showing the message", async () => {
    const { id, session, begin } = await talk();
    begin();
    say(session, "message.complete", { outcome: "completed", text: "Hi" });
    await tell(id, "The shop is down.");
    await settled();
    expect(sent().at(-1)).toMatchObject({ event: true, text: expect.stringContaining("not the owner") });
    expect(listMessages(id).map(({ role, status }) => [role, status])).toEqual([["owner", "done"], ["assistant", "done"], ["assistant", "streaming"]]);
    beginsWithLast();
    say(session, "message.delta", { text: "The shop is down, I am looking." });
    completes(session);
    expect(listMessages(id)).toHaveLength(3);
    expect(last(id)).toMatchObject({ role: "assistant", content: "The shop is down, I am looking.", status: "done" });
    expect(getPresence().presence).toBe("ready");
  });

  it("isn't mixed up with a question or with a helper that comes back at the same time", async () => {
    const { id, session, begin } = await talk();
    begin();
    await tell(id, "The shop is down.");
    await ask({ conversationId: id, text: "And now?", source: "chat" });
    completes(session);
    await settled();
    comesBack(session);
    completes(session, "The helper is back.");
    beginsWithLast();
    completes(session, "It is up again.");
    await settled();
    // It takes the next helper and the question together, and says that it is answering the question.
    const { id: question } = sent().at(-1)!;
    const [helper, own] = [waits("d2", { status: "started", execution_generation: 9, automation: true }), waits(question, { status: "started", execution_generation: 9 })];
    answers.set(session, 9);
    say(session, "session.info", { pending: [helper, own] });
    say(session, "message.start", { user_submission_id: question, user_prompt_batch: true }, { admission_id: helper.admission_id });
    completes(session, "Now all is well.");
    expect(listMessages(id).map(({ content, status }) => [content, status])).toEqual([
      ["Hello", "done"], ["Hi", "done"], ["The helper is back.", "done"], ["It is up again.", "done"], ["And now?", "done"], ["Now all is well.", "done"],
    ]);
    expect(sent()).toHaveLength(3);
  });

  it("may end in silence, unlike a question", async () => {
    const { id, session, begin } = await talk();
    begin();
    say(session, "message.complete", { outcome: "completed", text: " " });
    expect(last(id)).toMatchObject({ status: "failed", problem: expect.stringContaining("no answer") });
    await tell(id, "The backup is done.");
    await settled();
    beginsWithLast();
    completes(session, "");
    expect(last(id)).toMatchObject({ status: "done", content: "" });
  });

  it("says hello once, also when two signs of waking up come together", async () => {
    await Promise.all([greet(), greet()]);
    await settled();
    expect(listConversations().map(({ title }) => title)).toEqual(["Hello"]);
    expect(getSettings("assistant").greeting).toBe(listConversations()[0].id);
  });

  it("says hello once in its life, as soon as it has a brain", async () => {
    brain.now = null;
    await greet();
    expect(sent()).toHaveLength(0);
    brain.now = { label: "Test brain", local: true };
    await greet();
    await greet();
    await settled();
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({ event: true, text: expect.stringContaining("very first time") });
  });

  it("does nothing while it is switched off", async () => {
    const { id } = await answered();
    changeSettings("assistant", { on: false });
    expect(await tell(id, "The shop is down.")).toBe(false);
    await settled();
    expect(sent()).toHaveLength(1);
  });

  it("begins anew each time with what is done again and again", async () => {
    const words = "Delete the oldest copy";
    const first = await answered(words);
    engine.jobs = ["d1"];
    expect(await tell(first.id, `It is time.\n${words}`, { task: { words, entry: "" } })).toBe(true);
    await settled();
    const { session, text } = sent().at(-1)!;
    expect(session).not.toBe(first.session);
    expect(text).toBe(`[Switchyard says this, not the owner]\nIt is time.\n${words}`);
    // What was left at work in the old one ends, and it isn't listened to any more.
    expect(engine.calls.filter(({ method }) => method === "quiet")).toEqual([{ method: "quiet", params: { session: first.session, names: [] } }]);
    expect(engine.watched).toEqual(new Set([session]));
    // The owner's words decide whether it may only look.
    const mayOnlyLook = async (words: string) => {
      completes(session);
      await tell(first.id, "It is time.", { task: { words, entry: "" } });
      await settled();
      beginsWithLast();
      say(sent().at(-1)!.session, "tool.start", { tool_id: "a", name: `mcp__switchyard__app_power`, args: { app: words } });
      const { onlyAsked } = await placeOfCall("app_power", { app: words });
      completes(sent().at(-1)!.session);
      return onlyAsked;
    };
    beginsWithLast();
    expect(await mayOnlyLook("Are all my apps well?")).toBe(true);
    expect(await mayOnlyLook("Restart the shop.")).toBe(false);
  });

  it("writes into the activity how a planned task ended, also after a restart", async () => {
    const { id } = createConversation();
    const begun = async () => {
      const { id: entry } = recordActivity({ actor: SYSTEM, action: "assistant.task", title: "Planned task “Morning check”", result: "waiting" });
      await tell(id, "It is time.", { task: { words: "Look around", entry } });
      await settled();
      beginsWithLast();
      return { ...sent().at(-1)!, entry, ending: () => { const { result, error } = listActivity().find((one) => one.id === entry)!; return [result, error]; } };
    };
    const one = await begun();
    expect(one.ending()).toEqual(["waiting", null]);
    // The activity can't know that the engine goes on with it.
    finishActivity(one.entry, { result: "failed", error: "Switchyard was restarted while this was running. Check whether it was done." });
    engine.notes[one.session] = { pending: [waits(one.id, { status: "started" })] };
    restarted();
    await settled();
    begins(one.session, one.id);
    completes(one.session, "All is well");
    expect(one.ending()).toEqual(["done", null]);

    const two = await begun();
    await stopAnswer(id);
    expect(two.ending()).toEqual(["failed", "It was stopped before it was done."]);

    const three = await begun();
    brain.problem = "The limit is reached.";
    say(three.session, "message.complete", { outcome: "failed" });
    expect(three.ending()).toEqual(["failed", "The limit is reached."]);
  });
});

describe("the line about it", () => {
  it("says what its brain is doing, in the brain's own words", async () => {
    startEngine();
    const is = (stage: string, text: string) => {
      brain.state = { stage, text };
      publish({ type: "brain", state: { stage: "ready", text, progress: null } });
      return getPresence();
    };
    expect(is("waking", "Granite 4 reads its instructions: about 2 minutes left")).toEqual({ presence: "starting", note: "Granite 4 reads its instructions: about 2 minutes left" });
    expect(is("ready", "Granite 4 on this computer is ready.")).toEqual({ presence: "ready", note: "" });
    const { session, begin } = await talk();
    begin();
    expect(is("reading", "Granite 4 is reading: about 40 seconds left")).toEqual({ presence: "thinking", note: "Granite 4 is reading: about 40 seconds left" });
    // It knows better than the engine why there is no answer yet.
    say(session, "status.update", { text: "Provider temporarily unavailable, retrying" });
    expect(getPresence().note).toBe("Granite 4 is reading: about 40 seconds left");
    expect(is("answering", "Granite 4 is answering.")).toEqual({ presence: "thinking", note: "" });
    say(session, "status.update", { text: "Provider temporarily unavailable, retrying" });
    expect(getPresence().note).toBe("The brain doesn't answer. Trying again");
    expect(is("failing", "OpenAI has a problem right now. Try again in a while.")).toEqual({ presence: "thinking", note: "OpenAI has a problem right now. Try again in a while." });
    expect(is("memory", "Granite 4 ran out of memory. It wakes up again when there is room.")).toEqual({ presence: "problem", note: "Granite 4 ran out of memory. It wakes up again when there is room." });
    say(session, "message.complete", { outcome: "failed" });
    expect(getPresence().presence).toBe("problem");
    // Nothing is asked right now.
    expect(is("failing", "OpenAI has a problem right now. Try again in a while.")).toEqual({ presence: "ready", note: "" });
    expect(is("none", "No brain is chosen yet.").presence).toBe("problem");
  });
});
