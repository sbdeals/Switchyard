import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActionHistory, PlaybookDialog } from "@/components/ops-center/Health";
import { OpsCenter } from "@/components/ops-center/OpsCenter";
import { DEFAULT_BUDGETS, type OpsOverview } from "./model";

const ui = vi.hoisted(() => ({ states: [] as unknown[], index: 0 }));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState(initial: unknown) {
    const index = ui.index++;
    if (!(index in ui.states)) ui.states[index] = initial;
    return [ui.states[index], (value: unknown) => { ui.states[index] = value; }];
  },
  useId: () => "heading-" + ui.index++,
  useCallback: (fn: unknown) => fn,
  useRef: (current: unknown) => ({ current }),
  useEffect: () => {},
}));

afterEach(() => {
  ui.states = [];
  ui.index = 0;
  vi.unstubAllGlobals();
});

describe("Health center access and keyboard handling", () => {
  it("allows keyboard scrolling only when there is history to read", () => {
    const entry = { id: "id", at: "2026-01-01T00:00:00Z", serviceId: "app", playbook: "restart", outcome: "started" } as const;
    const history = renderToStaticMarkup(createElement(ActionHistory, { cards: [], audit: [entry] }));
    expect(history).toContain('tabindex="0" aria-label="Action history"');
    expect(renderToStaticMarkup(createElement(ActionHistory, { cards: [], audit: [] }))).not.toContain("tabindex=");
  });

  it("leaves a keyboard exit while the server is working and blocks repeated confirmation", () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    const dialog = PlaybookDialog({
      preview: {
        name: "Orders", serviceId: "orders", message: "Preview.",
        option: { id: "restart", label: "Restart", description: "Restart orders." },
      },
      onCancel, onConfirm, busy: true,
    });
    const html = renderToStaticMarkup(dialog);
    expect(html).toContain("Closing this window will not cancel it.");
    const [close, confirm] = dialog.props.children.props.children.at(-1).props.children;
    expect(close.props.children).toBe("Close");
    expect(close.props.disabled).toBeFalsy();
    expect(confirm.props["aria-disabled"]).toBe(true);
    confirm.props.onClick();
    expect(onConfirm).not.toHaveBeenCalled();
    close.props.onClick();
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("removes the previous service controls and digest on an unavailable refresh", async () => {
    const overview: OpsOverview = {
      cards: [], budgets: DEFAULT_BUDGETS, alerts: [], audit: [],
      digest: { date: "2026-02-01", summary: "Old workspace", markdown: "", text: "" },
    };
    ui.states = [overview, "12:00", "all", undefined, false];
    const fetch = vi.fn().mockResolvedValue(Response.json({ error: "private" }, { status: 503 }));
    vi.stubGlobal("fetch", fetch);
    const center = OpsCenter();
    const refresh = center.props.children[0].props.children[1];
    await refresh.props.onClick();
    expect(fetch).toHaveBeenCalledWith("/api/ops-center", expect.objectContaining({ redirect: "error" }));
    ui.index = 0;
    const html = renderToStaticMarkup(OpsCenter());
    expect(html).toContain("Could not refresh");
    expect(html).not.toMatch(/Old workspace|private|Edit service goals/);
  });
});
