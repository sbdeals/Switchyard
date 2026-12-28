import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EngineLink, type EngineEvent, type PendingTurn } from "./link";

/** A pretend engine at the other end of the line. */
const engine = {
  asked: [] as string[],
  answers: {} as Record<string, (params: Record<string, unknown>) => unknown>,
  /** "busy": it is at something long, and nearly everything has to wait for that. "dead": it says nothing any more. */
  state: "" as "" | "busy" | "dead",
  line: null as null | { onmessage?(event: { data: string }): void; onclose?(): void },
};
const says = (frame: object) => engine.line!.onmessage!({ data: JSON.stringify(frame) });
const tells = (type: string, seq: number, more: Partial<EngineEvent> = {}) => says({ method: "event", params: { type, session_id: "s", payload: {}, seq, replay_epoch: "e1", execution_generation: 1, ...more } });
class Wire {
  static OPEN = 1;
  readyState = 1;
  onmessage?(event: { data: string }): void;
  onclose?(): void;
  constructor() { engine.line = this; queueMicrotask(() => says({ method: "event", params: { type: "gateway.ready", session_id: "" } })); }
  send(text: string) {
    const { id, method, params } = JSON.parse(text) as { id: string; method: string; params: Record<string, unknown> };
    if (method !== "runtime.describe") engine.asked.push(method);
    if (engine.state === "dead" || (engine.state === "busy" && !["gateway.ping", "prompt.cancel"].includes(method))) return;
    queueMicrotask(() => {
      try { says({ id, result: engine.answers[method]?.(params) ?? {} }); } catch (error) { says({ id, error: { message: (error as Error).message, code: 4001 } }); }
    });
  }
  close() { this.readyState = 3; }
}

const heard: string[] = [];
const snapshot = (more: object = {}) => ({ running: false, messages: [], pending: [], execution_generation: 1, replay_epoch: "e1", last_sequence: 0, ...more });
let link: EngineLink;
const settled = () => vi.advanceTimersByTimeAsync(1);
beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", Wire);
  heard.length = 0;
  Object.assign(engine, { asked: [], state: "", answers: { "runtime.describe": () => ({ capabilities: ["durable-admission-v1", "event-replay-v1"] }), "session.resume": () => snapshot() } });
  link = new EngineLink({ address: async () => "engine:1", token: "t", onEvent: ({ type, seq, missed }) => { heard.push(`${type}${seq === undefined ? "" : ` ${seq}`}${missed ? " with a hole" : ""}`); } });
  await link.start();
});
afterEach(() => { link.close(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("listening to a conversation", () => {
  const events = (...numbers: number[]) => numbers.map((seq) => ({ type: "delta", session_id: "s", payload: {}, seq, replay_epoch: "e1", execution_generation: 1 }));

  it("brings what was said while the line was away, in its order and once", async () => {
    await link.watch("s");
    tells("delta", 1);
    engine.answers["session.events.since"] = ({ last_sequence }) => ({ events: events(2, 3).filter(({ seq }) => seq > Number(last_sequence)) });
    const resume = vi.fn(() => { tells("delta", 4); return snapshot({ last_sequence: 3 }); });
    engine.answers["session.resume"] = resume;
    engine.line!.onclose!();
    expect(link.connected).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(link.connected).toBe(true);
    tells("delta", 3);
    tells("delta", 5);
    expect(heard).toEqual(["snapshot", "delta 1", "delta 2", "delta 3", "delta 4", "delta 5"]);
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it("begins the running answer again when the engine was restarted, and says if a part of it is lost", async () => {
    await link.watch("s");
    engine.answers["session.resume"] = () => snapshot({ running: true, replay_epoch: "e2", last_sequence: 9 });
    engine.answers["session.events.since"] = () => ({ events: events(8, 9).map((event) => ({ ...event, replay_epoch: "e2" })) });
    await link.watch("s");
    expect(heard).toEqual(["snapshot", "snapshot", "delta 8", "delta 9"]);
    // It remembers only the last few hundred, and then it says none of them.
    engine.answers["session.resume"] = () => snapshot({ running: true, replay_epoch: "e3", last_sequence: 900 });
    engine.answers["session.events.since"] = () => ({ events: [], snapshot_required: true });
    await link.watch("s");
    tells("delta", 900, { replay_epoch: "e3" });
    tells("delta", 901, { replay_epoch: "e3" });
    expect(heard.slice(4)).toEqual(["snapshot with a hole", "delta 901"]);
  });

  it("asks again when the engine has stopped telling it", async () => {
    await link.watch("s");
    engine.answers["session.events.since"] = () => ({ events: events(1, 2) });
    says({ method: "event", params: { type: "session.replay_gap", session_id: "s", payload: {} } });
    expect(link.watching("s")).toBe(true);
    await settled();
    expect(heard).toEqual(["snapshot", "delta 1", "delta 2"]);
  });

  it("has nothing to tell of one that the engine doesn't know", async () => {
    engine.answers["session.resume"] = () => { throw new Error("not_found"); };
    await expect(link.watch("s")).rejects.toThrow("not_found");
    expect([heard, link.watching("s")]).toEqual([["snapshot"], false]);
  });

  it("isn't disturbed by one that is left", async () => {
    await link.watch("s");
    link.leave("s");
    engine.asked = [];
    engine.line!.onclose!();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(engine.asked).toEqual([]);
  });
});

describe("the line", () => {
  it("is lost when the engine says nothing any more", async () => {
    engine.state = "dead";
    await vi.advanceTimersByTimeAsync(26_000);
    expect(link.connected).toBe(false);
  });

  it("isn't lost when the engine is slow, only when it is stuck", async () => {
    engine.state = "busy";
    await vi.advanceTimersByTimeAsync(120_000);
    expect(link.connected).toBe(true);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(link.connected).toBe(false);
  });

  it("asks for one conversation after the other when it is back", async () => {
    engine.answers["session.events.since"] = () => ({ events: [] });
    for (const session of ["s", "t", "u"]) await link.watch(session);
    engine.asked = [];
    engine.line!.onclose!();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(engine.asked).toEqual(Array(3).fill(["session.resume", "session.events.since"]).flat());
  });
});

describe("ending everything in a conversation", () => {
  const waits = (admission_id: string, status: string): PendingTurn => ({ admission_id, status, execution_generation: 1 });
  const world = { pending: [] as PendingTurn[], helpers: [] as string[], lane: 0, programs: [] as string[] };
  beforeEach(() => {
    Object.assign(world, { pending: [], helpers: [], lane: 0, programs: [] });
    Object.assign(engine.answers, {
      "session.resume": () => snapshot({ pending: world.pending }),
      "prompt.cancel": ({ admission_ids = [] }: Record<string, unknown>) => { world.pending = world.pending.filter(({ admission_id, status }) => status === "unknown" || !(admission_ids as string[]).includes(admission_id)); },
      "prompt.resolve_unknown": ({ admission_id }: Record<string, unknown>) => { world.pending = world.pending.filter((one) => one.admission_id !== admission_id); },
      "subagent.list": () => ({ subagents: world.helpers.map((delegation_id) => ({ delegation_id })), outcomes: [{ delegation_id: "d0" }] }),
      "process.list": () => ({ processes: [...world.programs.map((session_id) => ({ session_id, status: "running" })), { session_id: "p0", status: "exited" }] }),
      "process.kill": ({ process_id }: Record<string, unknown>) => { if (process_id === "p2") throw new Error("process_not_found"); world.programs = world.programs.filter((one) => one !== process_id); },
      "process.stop": () => { const delegations = world.helpers.length + world.lane; Object.assign(world, { helpers: [], lane: 0 }); return { killed: 0, delegations }; },
    });
  });

  it("looks until nothing is left, also of what begins at the last moment", async () => {
    const jobs = new Set<string>();
    world.pending = [waits("a1", "unknown"), waits("a2", "queued"), waits("a3", "started")];
    world.programs = ["p1", "p2"];
    const quiet = link.quiet("s", ["q4"], jobs);
    // The answer that is just ending sends two helpers, and one of them still waits for its turn.
    engine.answers["prompt.resolve_unknown"] = () => { world.pending = []; Object.assign(world, { helpers: ["d1"], lane: 1 }); };
    await vi.advanceTimersByTimeAsync(100);
    expect(engine.asked.slice(0, 4)).toEqual(["prompt.cancel", "session.resume", "prompt.cancel", "prompt.resolve_unknown"]);
    world.programs = [];
    await vi.advanceTimersByTimeAsync(2_000);
    await quiet;
    expect(world).toEqual({ pending: [], helpers: [], lane: 0, programs: [] });
    expect([...jobs].sort()).toEqual(["d0", "d1", "p0", "p1", "p2"]);
    expect(engine.asked.at(-1)).toBe("process.stop");
  });

  it("begins with what it knows, and that doesn't wait for something long", async () => {
    engine.state = "busy";
    void link.quiet("s", ["q1"], new Set()).catch(() => {});
    await settled();
    expect(engine.asked).toEqual(["prompt.cancel", "session.resume"]);
  });

  it("asks for nothing twice when nothing is there", async () => {
    await link.quiet("s", [], new Set());
    expect(engine.asked).toEqual(["session.resume", "subagent.list", "process.list", "process.stop"]);
  });

  it("doesn't wait for ever for something that can't end", async () => {
    engine.answers["prompt.cancel"] = () => ({});
    world.pending = [waits("a1", "started")];
    let done = false;
    void link.quiet("s", [], new Set()).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(done).toBe(true);
  });

  it("fails when the line breaks, so that it is done again", async () => {
    engine.answers["prompt.cancel"] = () => { engine.line!.onclose!(); };
    world.pending = [waits("a1", "started")];
    await expect(link.quiet("s", [], new Set())).rejects.toThrow("connection lost");
  });
});
