import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpsCenter } from "@/components/ops-center/OpsCenter";
import { DEFAULT_BUDGETS, type OpsOverview } from "./model";

// Exercise the actual controls in the same node-only renderer as api-error-clients.test.ts.
type Control = { type: string; props: Record<string, unknown> };
const ui = vi.hoisted(() => ({
  controls: [] as Control[], states: [] as unknown[], cursor: 0,
  effects: [] as (() => void)[], fetch: vi.fn(), copy: vi.fn(),
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState(initial: unknown) {
    const index = ui.cursor++;
    if (!(index in ui.states)) ui.states[index] = initial;
    return [ui.states[index], (next: unknown) => { ui.states[index] = next; }];
  },
  useEffect(effect: () => void) { ui.effects.push(effect); },
}));
vi.mock("react/jsx-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-runtime")>();
  const capture = (fn: typeof runtime.jsx): typeof runtime.jsx => (type, props, key) => {
    if (typeof type === "string") ui.controls.push({ type, props: props as Record<string, unknown> });
    return fn(type, props, key);
  };
  return { ...runtime, jsx: capture(runtime.jsx), jsxs: capture(runtime.jsxs) };
});
vi.mock("react/jsx-dev-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-dev-runtime")>();
  const jsxDEV: typeof runtime.jsxDEV = (type, props, ...rest) => {
    if (typeof type === "string") ui.controls.push({ type, props: props as Record<string, unknown> });
    return runtime.jsxDEV(type, props, ...rest);
  };
  return { ...runtime, jsxDEV };
});

const serviceId = "checkout-1";
const overview: OpsOverview = {
  cards: [{
    name: "Checkout", serviceId, health: "red", status: "Stopped",
    cause: "Out of memory <script>", nextStep: "Check memory.",
    uptimePct: null, latencyMs: 340, errorPct: 0, cpuPct: null, memoryPct: 99.99999,
    checks: 0, requests: 15,
    playbooks: [{ id: "restart", label: "Restart service", description: "Brief interruption." }],
  }],
  alerts: [{ id: "alert-1", serviceId, metric: "latencyMs", acknowledged: false, name: "Checkout", message: "Slow service." }],
  budgets: DEFAULT_BUDGETS,
  digest: { date: "2026-06-01", summary: "One urgent issue", text: "Plain </textarea><script>", markdown: "# Digest" },
  audit: [{ id: "audit-1", at: "2026-06-01T00:00:00Z", serviceId, playbook: "restart", outcome: "failed" }],
};
const playbook = { serviceId, playbook: "restart", dryRun: true };

function render() {
  ui.controls = [];
  ui.effects = [];
  ui.cursor = 0;
  return renderToStaticMarkup(createElement(OpsCenter));
}
async function start() {
  expect(render()).toContain("Checking service health");
  ui.effects.forEach((effect) => effect());
  await vi.advanceTimersByTimeAsync(0);
  return render();
}
async function click(label: string) {
  const button = ui.controls.find(({ type, props }) => type === "button" &&
    [props.children].flat().some((item) => typeof item === "string" && item.trim() === label));
  expect(button).toBeDefined();
  (button!.props.onClick as () => void)();
  await vi.advanceTimersByTimeAsync(0);
  return render();
}

beforeEach(() => {
  ui.states = [];
  ui.fetch.mockReset().mockImplementation(async () => Response.json(overview));
  ui.copy.mockReset();
  vi.useFakeTimers();
  vi.stubGlobal("fetch", ui.fetch);
  vi.stubGlobal("navigator", { clipboard: { writeText: ui.copy } });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Service health dashboard", () => {
  it("uses text and accessible labels for health, distinguishes unknown from zero and escapes untrusted values", async () => {
    const html = await start();
    expect(ui.fetch).toHaveBeenCalledWith("/api/ops-center", expect.objectContaining({ cache: "no-store" }));
    expect(html).toContain("Urgent · Stopped");
    expect(html).toContain("Unknown");
    expect(html).toContain("0%");
    expect(html).toContain("340 ms");
    expect(html).toContain("Check memory.");
    expect(html).toContain("Restart · failed");
    expect(html).toContain("Out of memory &lt;script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).toContain('aria-label="Preview Restart service for Checkout"');
    expect(html).toContain('aria-label="Digest preview"');
    expect(html).toContain('name="latencyMs"');
    expect(await click("Working")).toContain("No services match this filter.");
    expect(await click("Urgent")).toContain("Urgent · Stopped");
  });

  it("previews before confirmation and never executes on cancel", async () => {
    await start();
    ui.fetch.mockResolvedValueOnce(Response.json({ result: { ...playbook, message: "Brief interruption." } }));
    const html = await click("Restart service");
    expect(JSON.parse(ui.fetch.mock.calls[1][1].body)).toEqual({ action: "playbook", ...playbook });
    expect(html).toContain('role="dialog" aria-modal="true"');
    expect(html).toContain("Brief interruption.");
    expect(html).toContain("Confirm Restart service");
    expect(await click("Cancel")).not.toContain('role="dialog"');
    expect(ui.fetch).toHaveBeenCalledTimes(2);
  });

  it("confirms only the previewed service and refreshes its health", async () => {
    await start();
    ui.fetch.mockResolvedValueOnce(Response.json({ result: { ...playbook, message: "Preview." } }))
      .mockResolvedValueOnce(Response.json({ result: { ...playbook, dryRun: false, message: "Restart requested." } }));
    await click("Restart service");
    expect(await click("Confirm")).toContain("Restart requested.");
    expect(ui.fetch.mock.calls[2][1]).toMatchObject({ method: "POST", redirect: "error" });
    expect(JSON.parse(ui.fetch.mock.calls[2][1].body)).toEqual({ ...playbook, action: "playbook", dryRun: false, confirmed: true });
    expect(ui.fetch).toHaveBeenCalledTimes(4);
  });

  it("refuses a mismatched preview, clears data on lost access and never reflects backend errors", async () => {
    await start();
    ui.fetch.mockResolvedValueOnce(Response.json({ result: { ...playbook, serviceId: "other", message: "secret" } }))
      .mockResolvedValueOnce(Response.json({ error: "secret" }, { status: 403 }));
    const html = await click("Restart service");
    expect(html).not.toContain("secret");
    expect(html).not.toContain('role="dialog"');
    const denied = await click("Refresh");
    expect(denied).toContain('role="alert"');
    expect(denied).not.toContain("secret");
    expect(denied).not.toContain("Checkout");
  });

  it("submits only the selected alert ID and shows refreshed acknowledgments", async () => {
    await start();
    ui.fetch.mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json({
      ...overview, alerts: [{ ...overview.alerts[0], acknowledged: true }],
    }));
    expect(await click("Acknowledge")).toContain("Acknowledged");
    expect(JSON.parse(ui.fetch.mock.calls[1][1].body)).toEqual({ action: "acknowledge", alertId: "alert-1" });
  });

  it("copies the selected report and leaves a readable preview when the clipboard is unavailable", async () => {
    await start();
    const select = ui.controls.find(({ type }) => type === "select")!;
    (select.props.onChange as (event: unknown) => void)({ target: { value: "markdown" } });
    expect(render()).toContain("# Digest");
    expect(await click("Copy digest")).toContain("Markdown copied.");
    expect(ui.copy).toHaveBeenCalledWith("# Digest");
    ui.copy.mockRejectedValueOnce(new Error("hidden credential"));
    expect(await click("Copy digest")).toContain("copy it manually");
    expect(render()).not.toContain("hidden credential");
  });
});
