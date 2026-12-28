import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TerminalLine, type LineState } from "./line";

class Source {
  static all: Source[] = [];
  static CLOSED = 2;
  readyState = 0;
  closed = false;
  private readonly heard = new Map<string, (event: { data: string }) => void>();
  constructor(readonly url: string) { Source.all.push(this); }
  addEventListener(name: string, hear: (event: { data: string }) => void) { this.heard.set(name, hear); }
  close() { this.closed = true; this.readyState = 2; }
  tell(name: string, data: unknown = {}) { this.heard.get(name)?.({ data: JSON.stringify(data) }); }
  /** What the program wrote, beginning at that place. */
  write(from: number, text: string, more = {}) { this.tell("message", { from, bytes: btoa(text), ...more }); }
}

const requests: { method: string; path: string; body: Record<string, unknown> | null; answer: (body: unknown, status?: number) => void }[] = [];
const flush = () => vi.advanceTimersByTimeAsync(0);

function screen() {
  const seen = { text: "", again: [] as string[], states: [] as LineState[] };
  const line = new TerminalLine({ app: "shop" }, {
    size: () => ({ cols: 100, rows: 30 }),
    show: (bytes, again) => { const text = new TextDecoder().decode(bytes); seen.text += text; if (again) seen.again.push(text); },
    clear: () => { seen.text = ""; },
    state: (state) => { seen.states.push(state); },
  });
  return { line, seen };
}

async function opened(id = "term_1") {
  const it = screen();
  it.line.start();
  requests.shift()!.answer({ id });
  await flush();
  Source.all.at(-1)!.tell("open");
  await flush();
  requests.shift()?.answer({});
  await flush();
  return { ...it, source: Source.all.at(-1)! };
}

beforeEach(() => {
  vi.useFakeTimers();
  Source.all = [];
  requests.length = 0;
  vi.stubGlobal("EventSource", Source);
  vi.stubGlobal("fetch", (path: string, init: RequestInit) => new Promise((resolve) => {
    requests.push({
      method: init.method ?? "GET", path, body: init.body ? JSON.parse(init.body as string) : null,
      answer: (body, status = 200) => resolve(Response.json(body, { status })),
    });
  }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("the line to a live terminal", () => {
  it("opens one as big as the window, shows what it writes, and says its size again", async () => {
    const { line, seen } = screen();
    line.start();
    expect(requests[0]).toMatchObject({ method: "POST", path: "/api/agent/terminals", body: { app: "shop", cols: 100, rows: 30 } });
    requests.shift()!.answer({ id: "term_1" });
    await flush();
    expect(Source.all[0].url).toBe("/api/agent/terminals/term_1?from=0");
    Source.all[0].tell("open");
    await flush();
    expect(requests.shift()).toMatchObject({ path: "/api/agent/terminals/term_1", body: { size: { cols: 100, rows: 30 } } });
    Source.all[0].write(0, "$ ");
    Source.all[0].write(2, "ls");
    expect(seen.text).toBe("$ ls");
    expect(seen.states).toEqual([{ is: "opening" }, { is: "open" }]);
  });

  it("sends what is typed in order, one request at a time", async () => {
    const { line } = await opened();
    line.type("a");
    line.type("b");
    line.type("c");
    expect(requests.map(({ body }) => body)).toEqual([{ text: "a" }]);
    requests.shift()!.answer({});
    await flush();
    expect(requests.map(({ body }) => body)).toEqual([{ text: "bc" }]);
  });

  it("sends Escape on its own, because programs take it and what comes at once as one key", async () => {
    const { line } = await opened();
    for (const key of ["i", "a", "\x1b", ":", "w", "q", "\r"]) line.type(key);
    const sent: unknown[] = [];
    while (requests.length) {
      sent.push(requests[0].body?.text);
      requests.shift()!.answer({});
      await flush();
    }
    expect(sent).toEqual(["i", "a\x1b", ":wq\r"]);
  });

  it("doesn't lose what is typed while the line is broken", async () => {
    const { line } = await opened();
    line.type("a");
    requests.shift()!.answer({ error: "Switchyard is restarting." }, 503);
    await flush();
    line.type("b");
    expect(requests).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(requests.map(({ body }) => body)).toEqual([{ text: "ab" }]);
  });

  it("goes on where it was when the browser has to connect again, and starts clean when something is missing", async () => {
    const { seen, source } = await opened();
    source.write(0, "one ");
    source.tell("error");
    expect(seen.states.at(-1)).toEqual({ is: "broken" });
    source.tell("open");
    source.write(4, "two");
    expect(seen.text).toBe("one two");
    source.write(900, "much later");
    expect(seen.text).toBe("much later");
  });

  it("gets a new one when the old one is gone, and says so", async () => {
    const { seen, source } = await opened();
    source.write(0, "before");
    source.readyState = Source.CLOSED;
    source.tell("error");
    await vi.advanceTimersByTimeAsync(2_000);
    requests.shift()!.answer({ id: "term_2" });
    await flush();
    expect(seen.text).toBe("");
    expect(Source.all.at(-1)!.url).toBe("/api/agent/terminals/term_2?from=0");
    Source.all.at(-1)!.tell("open");
    expect(seen.states.at(-1)).toEqual({ is: "open", isNew: true });
  });

  it("never types what was meant for the old one into the new one, and says so", async () => {
    const { line, seen, source } = await opened();
    line.type("cd old-uploads\r");
    requests.shift()!.answer({});
    await flush();
    // Switchyard goes away. One line is on its way at that moment, the other is typed a little later.
    line.type("rm -rf *\r");
    const lost = requests.shift()!;
    source.readyState = Source.CLOSED;
    source.tell("error");
    line.type("y\r");
    await vi.advanceTimersByTimeAsync(1_600);
    requests.shift()!.answer({ id: "term_2" });
    await flush();
    lost.answer({ error: "This terminal is closed." }, 404);
    Source.all.at(-1)!.tell("open");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(seen.states.at(-1)).toEqual({ is: "open", isNew: true, lost: true });
    line.type("ls\r");
    await flush();
    while (requests.length) { const { path, body, answer } = requests.shift()!; expect([path, body?.text]).not.toEqual([path, expect.stringMatching(/rm|y/)]); answer({}); await flush(); }
  });

  it("keeps what is typed while the first one is still being opened", async () => {
    const { line } = screen();
    line.start();
    line.type("ls\r");
    requests.shift()!.answer({ id: "term_1" });
    await flush();
    Source.all.at(-1)!.tell("open");
    await flush();
    expect(requests.shift()!.body).toMatchObject({ text: "ls\r" });
  });

  it("tells the screen what it has shown before", async () => {
    const { seen, source } = await opened();
    source.write(0, "old", { again: true });
    source.write(3, "new");
    expect(seen).toMatchObject({ text: "oldnew", again: ["old"] });
  });

  it("sends what somebody types while something from before is drawn, and nothing that the terminal answers to that", async () => {
    const { line } = await opened();
    const answers = ["\x1b[?1;2c", "\x1b[>0;276;0c", "\x1b[0n", "\x1b[12;40R", "\x1b[?2026;2$y", "\x1b[I", "\x1b[O", "\x1b]10;rgb:d9d9/d9d9/e6e6\x1b\\", "\x1bP1$r0m\x1b\\"];
    for (const text of [...answers, ..."ls\r", "\x1b[A", "\x1bOB", "\x1b[1;5C", "\x1bP", "\x1b[200~pasted\x1b[201~", "\x1b[<0;12;3M", "\x1b"]) line.type(text, true);
    const sent: unknown[] = [];
    while (requests.length) { sent.push(requests[0].body?.text); requests.shift()!.answer({}); await flush(); }
    expect(sent.join("")).toBe("ls\r\x1b[A\x1bOB\x1b[1;5C\x1bP\x1b[200~pasted\x1b[201~\x1b[<0;12;3M\x1b");
    // To what a program asks now, it does answer.
    line.type(answers[0]);
    expect(requests.map(({ body }) => body)).toEqual([{ text: answers[0] }]);
  });

  it("shows how the program ended and lets go", async () => {
    const { line, seen, source } = await opened();
    source.tell("end", { code: 1 });
    expect(seen.states.at(-1)).toEqual({ is: "ended", code: 1 });
    expect(source.closed).toBe(true);
    line.type("x");
    expect(requests).toHaveLength(0);
  });

  it("says why it couldn't be opened", async () => {
    const { line, seen } = screen();
    line.start();
    requests.shift()!.answer({ error: "It isn't running." }, 409);
    await flush();
    expect(seen.states.at(-1)).toEqual({ is: "failed", problem: "It isn't running." });
  });

  it("forgets what is typed after somebody signed out: much later it could answer another question", async () => {
    const { line, seen, source } = await opened();
    const sent: unknown[] = [];
    line.type("rm old\r");
    requests.shift()!.answer({ error: "Your session expired. Sign in again." }, 401);
    source.readyState = Source.CLOSED;
    source.tell("error");
    await vi.advanceTimersByTimeAsync(1_500);
    line.type("n\r");
    const [opening, typing] = requests.splice(0).sort((a, b) => a.path.length - b.path.length);
    expect([opening.path, typing.path]).toEqual(["/api/agent/terminals", "/api/agent/terminals/term_1"]);
    for (const { answer } of [opening, typing]) { answer({ error: "Your session expired. Sign in again." }, 401); await flush(); }
    expect(seen.states.at(-1)).toMatchObject({ is: "failed" });
    line.type("y\r");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(requests).toHaveLength(0);
    // They signed in again in another tab, and come back to this one.
    line.pause();
    line.resume();
    Source.all.at(-1)!.tell("open");
    line.type("ls\r");
    await flush();
    while (requests.length) { sent.push(requests[0].body?.text); requests.shift()!.answer({}); await flush(); }
    expect(sent.filter(Boolean)).toEqual(["ls\r"]);
  });

  it("leaving lets the program go on, ending ends it", async () => {
    const one = await opened();
    one.line.leave();
    expect(one.source.closed).toBe(true);
    expect(requests).toHaveLength(0);
    const two = await opened("term_2");
    two.line.end();
    expect(requests[0]).toMatchObject({ method: "DELETE", path: "/api/agent/terminals/term_2" });
    expect(two.source.closed).toBe(true);
  });

  it("gives the connection back while the page is hidden", async () => {
    const { line, source } = await opened();
    source.write(0, "abc");
    line.pause();
    expect(source.closed).toBe(true);
    line.resume();
    expect(Source.all.at(-1)!.url).toBe("/api/agent/terminals/term_1?from=3");
  });
});
