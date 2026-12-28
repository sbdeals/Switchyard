import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AssistantInfo } from "@/agent/lib/assistant/types";
import { AssistantProvider } from "@/agent/components/shell/assistant";
import { LiveProvider } from "@/agent/components/shell/live";
import { useWelcome } from "./Welcome";

// Real setup, reachability and live hooks. Only the network and the clock are simulated.
class Line extends EventTarget {
  static current: Line;
  constructor() { super(); Line.current = this; }
  close() {}
}

const open = vi.fn();
const initial = { on: false, isNew: true, name: "Phil", ownerName: "Sam", brain: { label: "Local", local: true } } as AssistantInfo;
const starting = { ...initial, on: true, isNew: false, presence: "starting" };
const awake = { ...starting, greeting: "conversation-1" };
const request = vi.fn<typeof fetch>();
let root: ReturnType<typeof createRoot>;
let page: ReturnType<typeof useWelcome>;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { HTMLIFrameElement: class {}, setInterval, clearInterval, setTimeout, clearTimeout });
  vi.stubGlobal("document", { visibilityState: "visible", addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("EventSource", Line);
  vi.stubGlobal("fetch", request);
  request.mockReset();
  open.mockClear();
  const Page = () => { page = useWelcome(open); return null; };
  const child = createElement(AssistantProvider, { initial } as React.ComponentProps<typeof AssistantProvider>, createElement(Page));
  root = createRoot({ nodeType: 1, nodeName: "DIV", tagName: "DIV", ownerDocument: { nodeType: 9, addEventListener() {} }, addEventListener() {} } as unknown as Element);
  const previous = Line.current;
  root.render(createElement(LiveProvider, { enabled: true } as React.ComponentProps<typeof LiveProvider>, child));
  await vi.waitFor(() => expect(Line.current).not.toBe(previous));
  page.setStep("wake");
  await vi.waitFor(() => expect(page.step).toBe("wake"));
});
afterEach(async () => {
  root.unmount();
  await vi.advanceTimersByTimeAsync(50);
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("uses the Wake response immediately and ignores a stale GET that arrives after it", async () => {
  let finish!: (response: Response) => void;
  request.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const old = page.reload();
  request.mockResolvedValueOnce(Response.json(starting));
  await page.wake();
  await vi.waitFor(() => expect(page.waking).toBe(true));
  expect(request).toHaveBeenCalledTimes(2);
  finish(Response.json({ ...initial, name: "Old", brain: null }));
  await old;
  expect(page.info).toMatchObject(starting);
  expect(page.busy).toBe(false);
});

it.each(["first open", "reconnect", "poll"])("finds a missed greeting on %s without repeating Wake", async (when) => {
  if (when === "reconnect") {
    request.mockResolvedValueOnce(Response.json(initial));
    Line.current.dispatchEvent(new Event("open"));
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  }
  request.mockResolvedValueOnce(Response.json(starting));
  await page.wake();
  await vi.waitFor(() => expect(page.waking).toBe(true));
  request.mockImplementation(async () => Response.json(awake));
  if (when === "poll") await vi.advanceTimersByTimeAsync(10_100);
  else Line.current.dispatchEvent(new Event("open"));
  await vi.waitFor(() => expect(open).toHaveBeenCalledWith(awake.greeting));
  expect(request.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
});

it("bounds blocked requests and reads the saved result as soon as the health probe recovers", async () => {
  const deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms);
    return controller.signal;
  });
  let online = false;
  request.mockImplementation(async (url, init) => {
    if (init?.method === "POST") {
      return new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
    }
    if (!online) throw new TypeError("Offline");
    return Response.json(url === "/api/health" ? { ok: true } : awake);
  });
  const waking = page.wake();
  await vi.waitFor(() => expect(page.busy).toBe(true));
  await vi.advanceTimersByTimeAsync(15_000);
  await waking;
  await vi.waitFor(() => expect(page.busy).toBe(false));
  expect(page.step).toBe("wake");
  expect(page.info).toMatchObject(initial);
  expect(deadline).toHaveBeenCalledWith(15_000);
  await vi.advanceTimersByTimeAsync(9_100);
  expect(open).not.toHaveBeenCalled();
  vi.stubGlobal("document", { ...document, visibilityState: "hidden" }); // Pause visible-tab polling.
  online = true;
  await vi.advanceTimersByTimeAsync(3_000);
  await vi.waitFor(() => expect(open).toHaveBeenCalledWith(awake.greeting));
  expect(request.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
});
