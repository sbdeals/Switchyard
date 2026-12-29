import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { followLog, type Line } from "./live-log";

/** The connection as the browser has it. */
class Source extends EventTarget {
  static CLOSED = 2;
  static all: Source[] = [];
  readyState = 1;
  constructor(readonly url: string) { super(); Source.all.push(this); }
  close() { this.readyState = Source.CLOSED; }
  open() { this.dispatchEvent(new Event("open")); this.dispatchEvent(new Event("reset")); }
  write(...texts: string[]) { for (const text of texts) this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ ts: 1, text }) })); }
  break(readyState: number) { this.readyState = readyState; this.dispatchEvent(new Event("error")); }
}

const url = "/api/agent/services/logs?app=shop";
const last = () => Source.all.at(-1)!;
let shown: Line[][], states: (boolean | string)[], stop: () => void;
const texts = () => shown.at(-1)?.map(({ text }) => text);

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", Source);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "Dokploy doesn't answer right now." }, { status: 503 })));
  [Source.all, shown, states] = [[], [], []];
  stop = followLog(url, { lines: (lines) => { shown.push(lines); }, connected: () => { states.push(true); }, broken: () => { states.push(false); }, problem: (text) => { states.push(text); } });
});
afterEach(() => { stop(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("shows what a busy app writes a few times a second, not line by line", async () => {
  last().open();
  for (let tenth = 0; tenth < 10; tenth++) {
    last().write(...Array.from({ length: 100 }, (_, at) => `line ${tenth * 100 + at}`));
    await vi.advanceTimersByTimeAsync(100);
  }
  expect(shown.length).toBeLessThanOrEqual(10);
  expect(texts()).toEqual(Array.from({ length: 1000 }, (_, at) => `line ${at}`));
  expect(new Set(shown.at(-1)!.map(({ id }) => id)).size).toBe(1000);
  last().write(...Array.from({ length: 5000 }, (_, at) => `more ${at}`));
  await vi.advanceTimersByTimeAsync(100);
  expect(shown.at(-1)!.length).toBeLessThanOrEqual(2001);
  expect(texts()!.at(-1)).toBe("more 4999");
});

it("shows the lines once after a break, and never an empty log in between", async () => {
  last().open();
  last().write("one", "two");
  await vi.advanceTimersByTimeAsync(200);
  last().break(0);
  last().open();
  await vi.advanceTimersByTimeAsync(2_000);
  last().write("one", "two", "three");
  await vi.advanceTimersByTimeAsync(200);
  expect(texts()).toEqual(["one", "two", "three"]);
  expect(shown.every((lines) => lines.length > 0)).toBe(true);
  expect(Source.all).toHaveLength(1);
});

it("says why there is no log, and tries again until there is one", async () => {
  last().break(2);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(states).toEqual([false, "Dokploy doesn't answer right now."]);
  expect(Source.all).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(Source.all.map((source) => source.url)).toEqual([url, url]);
  last().open();
  last().write("back");
  await vi.advanceTimersByTimeAsync(200);
  expect(states.at(-1)).toBe(true);
  expect(texts()).toEqual(["back"]);
});

it("does nothing more once the log is closed", async () => {
  last().open();
  last().write("one");
  last().break(2);
  stop();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(shown).toEqual([]);
  expect(states).toEqual([true, false]);
  expect(Source.all).toHaveLength(1);
});
