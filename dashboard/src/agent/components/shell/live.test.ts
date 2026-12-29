import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const noAnswer = vi.hoisted(() => vi.fn());
vi.mock("@/agent/lib/reach", () => ({ noAnswer }));
const api = vi.hoisted(() => vi.fn(async () => { throw new Error("signed out"); }));
vi.mock("./api", () => ({ api }));
import { LiveProvider } from "./live";

/** What the page knows of a line: nothing, until something comes. */
class Line extends EventTarget {
  static readonly CLOSED = 2;
  static all: Line[] = [];
  readyState = 0;
  constructor(readonly path: string) { super(); Line.all.push(this); }
  close() { this.readyState = 2; }
  comes(type: string) { this.dispatchEvent(new Event(type)); }
}

let root: ReturnType<typeof createRoot>;
beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { HTMLIFrameElement: class {}, setInterval, clearInterval, setTimeout, clearTimeout });
  vi.stubGlobal("document", { visibilityState: "visible", addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("EventSource", Line);
  Line.all = [];
  noAnswer.mockClear();
  api.mockClear();
  // A real React root: nothing is drawn, so it needs almost nothing of a browser.
  root = createRoot({ nodeType: 1, nodeName: "DIV", tagName: "DIV", ownerDocument: { nodeType: 9, addEventListener() {} }, addEventListener() {} } as unknown as Element);
  root.render(createElement(LiveProvider, { enabled: true } as React.ComponentProps<typeof LiveProvider>));
  await vi.waitFor(() => expect(Line.all).toHaveLength(1));
});
afterEach(async () => { root.unmount(); await vi.advanceTimersByTimeAsync(50); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("notices when nothing comes any more, although nobody has closed the line", async () => {
  Line.all[0].comes("open");
  for (let i = 0; i < 10; i++) { await vi.advanceTimersByTimeAsync(20_000); Line.all[0].comes("alive"); }
  expect([Line.all.length, noAnswer.mock.calls.length]).toEqual([1, 0]);
  // The computer it runs on has lost its power.
  await vi.advanceTimersByTimeAsync(60_000);
  expect([Line.all.length, noAnswer.mock.calls.length]).toEqual([2, 1]);
  expect(Line.all[0].readyState).toBe(2);
});

it("finds out why it was refused, once: this line can't say that the sign-in has ended", async () => {
  Line.all[0].comes("open");
  Line.all[0].comes("error");
  expect(api).not.toHaveBeenCalled();
  for (let i = 0; i < 4; i++) {
    const line = Line.all.at(-1)!;
    line.readyState = Line.CLOSED;
    line.comes("error");
    await vi.advanceTimersByTimeAsync(5_000);
  }
  expect(Line.all).toHaveLength(5);
  expect(api).toHaveBeenCalledTimes(1);
  // Signed in again in another tab, and out again later.
  Line.all.at(-1)!.comes("open");
  Line.all.at(-1)!.readyState = Line.CLOSED;
  Line.all.at(-1)!.comes("error");
  expect(api).toHaveBeenCalledTimes(2);
});

it("asks whether Switchyard is there when the line ends", async () => {
  Line.all[0].comes("error");
  expect(noAnswer).toHaveBeenCalledTimes(1);
});
