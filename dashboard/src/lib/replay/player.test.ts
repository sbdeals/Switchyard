import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReplayPlayer, type OpenService } from "@/components/replay/ReplayPlayer";
import { exampleChapters, exampleReplay } from "./example";

// Exercise the callbacks on the rendered controls in the Node test environment.
type Control = { title?: string; children?: unknown; value?: number; onClick?: () => void;
  onChange?: (event: { target: { checked: boolean } }) => void; "aria-label"?: string };
const ui = vi.hoisted(() => ({
  values: [] as unknown[], cursor: 0, controls: new Map<string, Control>(),
  effects: [] as (() => void | (() => void))[],
  capture(tag: unknown, props: Control) {
    if (tag !== "button" && tag !== "input") return;
    const children = [props.children].flat().filter((c) => typeof c === "string").join("").trim();
    const label = props["aria-label"] ?? props.title ?? (tag === "input" ? "hints" : children);
    this.controls.set(label, props);
  },
}));

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState(initial: unknown) {
    const i = ui.cursor++;
    if (!(i in ui.values)) ui.values[i] = typeof initial === "function" ? initial() : initial;
    return [ui.values[i], (value: unknown) => { ui.values[i] = typeof value === "function" ? value(ui.values[i]) : value; }];
  },
  useEffect(effect: () => void | (() => void)) { ui.effects.push(effect); },
}));
vi.mock("react/jsx-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-runtime")>();
  const capture = (jsx: typeof runtime.jsx): typeof runtime.jsx => (tag, props, key) => {
    ui.capture(tag, props as Control);
    return jsx(tag, props, key);
  };
  return { ...runtime, jsx: capture(runtime.jsx), jsxs: capture(runtime.jsxs) };
});
vi.mock("react/jsx-dev-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-dev-runtime")>();
  const jsxDEV: typeof runtime.jsxDEV = (tag, props, ...rest) => {
    ui.capture(tag, props as Control);
    return runtime.jsxDEV(tag, props, ...rest);
  };
  return { ...runtime, jsxDEV };
});

function render(onOpen?: OpenService) {
  ui.cursor = 0;
  ui.controls.clear();
  ui.effects = [];
  return renderToStaticMarkup(createElement(ReplayPlayer, { input: exampleReplay, onOpen }));
}

function click(label: string) {
  const control = ui.controls.get(label);
  expect(control?.onClick, label).toBeTypeOf("function");
  control!.onClick!();
}

beforeEach(() => {
  ui.values = [];
  vi.stubGlobal("fetch", vi.fn());
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Replay player", () => {
  it("shows completion separately from zero running replicas across the inspector, map, events and brief", () => {
    const { nodes, until, range } = exampleReplay;
    const id = nodes[0].id;
    const html = renderToStaticMarkup(createElement(ReplayPlayer, { onOpen: vi.fn(), input: {
      nodes: [nodes[0]], edges: [], until, range,
      observations: [{ id, ts: until, health: "not-running", running: 0, total: 1, samples: 1, cpu: null, memory: null, errors: null }],
      deploys: [{ id, ts: until - 1, mark: "succeeded" }],
    } }));
    expect(html).toContain("Not running, 0/1 running, deploy completed");
    expect(html.split('aria-label="Selected service"')[1].split("</section>")[0]).toContain("Deploy completed");
    expect(html).not.toMatch(/succeed|success/i);
  });

  it("compares a pinned chapter with the later outage without opening any real services", () => {
    render();
    click(exampleChapters[1].title);
    expect(render()).toContain("97%");
    expect(ui.controls.get("Replay time")?.value).toBe(exampleChapters[1].index);
    click("Pin to compare");
    render();
    click(exampleChapters[2].title);
    const html = render();
    expect(html).toContain("vs 97%");
    expect(html).toContain("0/1 running");
    expect(ui.controls.has("logs")).toBe(false);
    click("Clear comparison");
    expect(render()).not.toContain("vs 97%");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rehearses a dependency loss, drops inferred risk and resets without changing evidence", () => {
    render();
    click(exampleChapters[3].title);
    render();
    click("Redis");
    const before = render();
    click("Simulate loss");
    const simulated = render();
    expect(simulated).toContain("3 dependent services");
    expect(simulated).toContain("Includes a hint");
    expect(simulated).toContain("1/1 running");
    expect(simulated.match(/>Running</g)).toEqual(before.match(/>Running</g));
    ui.controls.get("hints")!.onChange!({ target: { checked: false } });
    const explicit = render();
    expect(explicit).toContain("2 dependent services");
    expect(explicit).not.toContain("Includes a hint");
    click("End rehearsal");
    expect(render()).not.toContain("Simulated loss");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("routes a selected app and database to valid workspace tabs", () => {
    const open = vi.fn();
    render(open);
    expect(ui.controls.has(exampleChapters[0].title)).toBe(false);
    click("Deploys");
    click("Postgres");
    render(open);
    expect(ui.controls.has("Deploys")).toBe(false);
    click("metrics");
    click("logs");
    expect(open.mock.calls).toEqual([["storefront", "deployments"], ["postgres", "metrics"], ["postgres", "logs"]]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("cancels the pending playhead advance and visibility listener when playback unmounts", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { setTimeout, clearTimeout });
    vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    render();
    click("Play replay");
    render();
    const cleanups = ui.effects.map((effect) => effect());
    expect(vi.getTimerCount()).toBe(1);
    cleanups.forEach((cleanup) => cleanup?.());
    expect(vi.getTimerCount()).toBe(0);
    expect(document.removeEventListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
  });
});
