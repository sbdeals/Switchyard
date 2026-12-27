import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FlowCanvas, newStep } from "@/components/workflows/FlowCanvas";
import { TriggerEditor } from "@/components/workflows/TriggerEditor";
import { RunHistory } from "@/components/workflows/RunHistory";
import { WorkflowStudio } from "@/components/workflows/WorkflowStudio";
import { setSessionExpired } from "@/lib/session-expiry";

const ui = vi.hoisted(() => ({
  states: [] as unknown[], effects: [] as (() => void | (() => void))[], index: 0,
}));

vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useState(initial: unknown) {
    const index = ui.index++;
    if (!(index in ui.states)) ui.states[index] = initial;
    return [ui.states[index], (value: unknown) => { ui.states[index] = value; }];
  },
  useEffect(effect: () => void | (() => void)) { ui.effects.push(effect); },
}));

function render(element: React.ReactElement) {
  ui.index = 0;
  ui.effects = [];
  return renderToStaticMarkup(element);
}

beforeEach(() => {
  ui.states = [];
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setSessionExpired(false);
});

describe("workflow access and keyboard navigation", () => {
  it("gives repeated fields independent named focus targets on both sides of a branch", () => {
    const html = render(createElement(FlowCanvas, {
      steps: [{ type: "condition", field: "count", equals: "1", then: [newStep("http")], else: [newStep("http")] }],
      change: vi.fn(), remaining: 21,
    }));
    for (const branch of ["then", "else"]) {
      expect(html).toContain('role="group" aria-label="Step 1.' + branch + '.1 · HTTP request" tabindex="-1"');
    }
  });

  it("pairs a pressed trigger with a visible check mark", () => {
    const html = render(createElement(TriggerEditor, { trigger: { type: "webhook" }, change: vi.fn() }));
    expect(html).toMatch(/aria-pressed="true"[^>]*>.*Webhook.*lucide-check/);
    expect(html.match(/lucide-check/g)).toHaveLength(1);
  });

  it.each([401, 403, 404])("stops polling and clears history after HTTP %i", async status => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json([{
        id: "run", status: "succeeded", durationMs: 12, startedAt: "2026-12-25T17:00:00Z", steps: [],
      }]))
      .mockResolvedValueOnce(Response.json({ error: "private details" }, { status }));
    vi.stubGlobal("fetch", fetch);
    const denied = vi.fn();
    const element = createElement(RunHistory, { workflowId: "flow", onAccessLost: denied });
    render(element);
    const cleanup = ui.effects[0]();
    await vi.advanceTimersByTimeAsync(0);
    expect(render(element)).toMatch(/role="status">Latest live run at .* is succeeded/);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(denied).toHaveBeenCalledExactlyOnceWith(status);
    expect(render(element)).not.toContain("succeeded");
    cleanup?.();
  });

  it.each([401, 403])("withholds the editor and offers recovery on denied library access (%i)", async status => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "do-not-echo" }, { status })));
    const editor = createElement(WorkflowStudio);
    render(editor);
    const cleanup = ui.effects[0]();
    await vi.advanceTimersByTimeAsync(0);
    const html = render(editor);
    expect(html).toContain('role="alert"');
    expect(html).toContain(status === 401 ? "/api/session/expired?next=%2Fworkflows" : "Reload workflows");
    expect(html).not.toContain("do-not-echo");
    expect(html).not.toContain("Flow canvas");
    cleanup?.();
  });
});
