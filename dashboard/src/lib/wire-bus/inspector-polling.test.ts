import { Children, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectWires } from "@/components/wire-bus/ProjectWires";

// Retain hook slots across static renders so the test drives the real poller,
// replay handler and refresh callbacks in the dashboard's node test environment.
const ui = vi.hoisted(() => ({
  cursor: 0, slots: [] as unknown[], effects: [] as (() => void | (() => void))[],
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState(initial: unknown) {
    const i = ui.cursor++;
    if (!(i in ui.slots)) ui.slots[i] = initial;
    return [ui.slots[i], (value: unknown) => { ui.slots[i] = value; }];
  },
  useRef(initial: unknown) {
    return ui.slots[ui.cursor++] ??= { current: initial };
  },
  useEffect(effect: () => void | (() => void)) { ui.effects.push(effect); },
}));

const fetch = vi.fn();
const page = { traces: [], deadLetters: [{
  envelopeId: "doc-1", wireId: "inbox", dataClass: "private", status: "pending", code: "STALLED",
  failedAt: "2026-12-25T00:00:00.000Z", attempt: 1, errorMessage: "Bearer raw",
}], summary: { total: 1, succeeded: 0, pending: 1 } };
const router = {
  policy: { localOnly: ["private", "restricted-pii"] }, workers: [],
  budget: { budgetMicroUsd: 100, spentMicroUsd: 0, reservedMicroUsd: 0, remainingMicroUsd: 100 },
};
let cleanup: (() => void) | void;
function render() {
  ui.cursor = 0;
  ui.effects = [];
  const panel = ProjectWires({ projectId: "office" });
  let replay: (() => void) | undefined, denied: (() => void) | undefined;
  function visit(node: ReactNode) {
    if (!isValidElement<{ "aria-label"?: string; children?: ReactNode; onClick?: () => void; onAccessDenied?: () => void }>(node)) return;
    if (node.props["aria-label"] === "Safe Replay for doc-1") replay = node.props.onClick;
    if (node.props.onAccessDenied) denied = node.props.onAccessDenied;
    Children.forEach(node.props.children, visit);
  }
  visit(panel);
  return { html: renderToStaticMarkup(panel), replay, denied };
}

describe("wire inspector polling", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    ui.slots = [];
    fetch.mockReset().mockResolvedValueOnce(Response.json(page)).mockResolvedValueOnce(Response.json(router));
    vi.stubGlobal("fetch", fetch);
    expect(render().html).toContain("Loading wires");
    cleanup = ui.effects[0]();
    await vi.advanceTimersByTimeAsync(0);
  });
  afterEach(() => {
    cleanup?.();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("sends one replay, then forgets the envelope when an environment disappears", async () => {
    const { replay, html } = render();
    expect(html).toContain('tabindex="0" aria-label="Pending deliveries"');
    expect(html).not.toContain("Bearer raw");
    fetch.mockResolvedValueOnce(Response.json({ committed: true }))
      .mockResolvedValueOnce(Response.json({ ...page, deadLetters: [], summary: { total: 0, succeeded: 0, pending: 0 } }))
      .mockResolvedValueOnce(Response.json(router));
    replay!();
    replay!();
    expect(render().html).toContain("Replaying delivery");
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch.mock.calls.filter(([, options]) => options.method === "POST")).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(5);
    const after = render().html;
    expect(after).toContain("Replay completed");
    expect(after).toContain("No pending dead letters");
    expect(after).not.toContain("doc-1");
  });

  it("drops data and cancels an older poll on preview denial and on unmount", async () => {
    fetch.mockImplementation(() => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(10_000);
    const { denied, html } = render();
    expect(html).toContain("doc-1");
    denied!();
    expect(render().html).toContain("Access denied");
    expect(render().html).not.toContain("doc-1");
    for (const [, options] of fetch.mock.calls.slice(2)) expect(options.signal.aborted).toBe(true);
    cleanup?.();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("shows a fixed, retryable refresh error without exposing a response message", async () => {
    fetch.mockResolvedValueOnce(Response.json({ error: "Bearer raw" }, { status: 503 }))
      .mockResolvedValueOnce(Response.json(router));
    await vi.advanceTimersByTimeAsync(10_000);
    const { html } = render();
    expect(html).toContain('role="alert"');
    expect(html).toContain("Retry");
    expect(html).not.toMatch(/Bearer|doc-1/);
  });
});
