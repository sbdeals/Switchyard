import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DashboardNav } from "../components/DashboardNav";
import { CopyBlock } from "../components/planner-ui";
import { NodeEditor, PolicyEditor } from "../components/fleet-mesh/FleetEditors";
import { Configurations, PolicyCheck } from "../components/fleet-mesh/FleetPolicy";
import { FleetStudio } from "../components/fleet-mesh/FleetStudio";
import { MigrationStudio } from "../components/migrations/MigrationStudio";
import { CutoverRunbook } from "../components/migrations/CutoverRunbook";
import { analyzeFleet, sampleFleet } from "./fleet-mesh";
import { MAX_IMPORT_BYTES } from "./migrations/import-types";
import { generatePlaybook, sampleProfile } from "./migrations/playbook";

// As in api-error-clients.test.ts, exercise real control callbacks between SSR renders.
type Control = { tag: string; props: Record<string, unknown> };
const ui = vi.hoisted(() => ({
  values: [] as unknown[], cursor: 0, controls: [] as Control[],
  effects: [] as (() => void | (() => void))[],
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState(initial: unknown) {
    const i = ui.cursor++;
    if (!(i in ui.values)) ui.values[i] = typeof initial === "function" ? initial() : initial;
    return [ui.values[i], (next: unknown) => {
      ui.values[i] = typeof next === "function" ? next(ui.values[i]) : next;
    }];
  },
  useEffect(effect: () => void | (() => void)) { ui.effects.push(effect); },
}));
vi.mock("react/jsx-dev-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-dev-runtime")>();
  const jsxDEV: typeof runtime.jsxDEV = (type, props, ...rest) => {
    if (typeof type === "string") ui.controls.push({ tag: type, props: props as Control["props"] });
    return runtime.jsxDEV(type, props, ...rest);
  };
  return { ...runtime, jsxDEV };
});
vi.mock("react/jsx-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-runtime")>();
  const capture = (fn: typeof runtime.jsx): typeof runtime.jsx => (type, props, key) => {
    if (typeof type === "string") ui.controls.push({ tag: type, props: props as Control["props"] });
    return fn(type, props, key);
  };
  return { ...runtime, jsx: capture(runtime.jsx), jsxs: capture(runtime.jsxs) };
});

beforeEach(() => { ui.values = []; });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function render(element: ReactNode) {
  ui.cursor = 0;
  ui.controls = [];
  ui.effects = [];
  return renderToStaticMarkup(element);
}

function expectLabels(html: string) {
  const controls = html.match(/<(?:input|textarea|select)\b[^>]*>/g) ?? [];
  expect(controls.length).toBeGreaterThan(0);
  const labels = [...html.matchAll(/<label\b[^>]*>([\s\S]*?)<\/label>/g)].map((match) => match[1]);
  for (const control of controls) {
    const index = labels.findIndex((body) => body.includes(control));
    const label = index < 0 ? undefined : labels.splice(index, 1)[0];
    const title = label?.replace(/<select[\s\S]*?<\/select>/g, "").replace(/<[^>]*>/g, "").trim();
    expect(title || control.match(/aria-label="([^"]+)"/)?.[1], control).toBeTruthy();
  }
  expect(html).not.toMatch(/tabindex="[1-9]/i);
}

describe("planner controls", () => {
  it.each(["/", "/fleet", "/migrations"] as const)("marks only %s as the active navigation link", (current) => {
    const html = render(createElement(DashboardNav, { current }));
    expect(html).toContain('<nav aria-label="Dashboard"');
    const anchors = html.match(/<a\b[^>]*>/g) ?? [];
    expect(anchors.map((tag) => tag.match(/href="([^"]+)"/)?.[1])).toEqual(["/", "/fleet", "/migrations"]);
    expect(anchors.filter((tag) => tag.includes('aria-current="page"'))).toEqual([expect.stringContaining(`href="${current}"`)]);
  });

  it("keeps previews keyboard-scrollable and offers manual copying on clipboard denial", async () => {
    const preview = createElement(CopyBlock, { label: "Tunnel YAML", text: "<example>" });
    const html = render(preview);
    expect(html).toMatch(/<pre[^>]*tabindex="0"[^>]*aria-label="Tunnel YAML"/i);
    expect(html).toContain('&lt;example&gt;');
    const copy = ui.controls.find(({ props }) => props["aria-label"] === "Copy Tunnel YAML");
    vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockRejectedValue(new Error("CANARY")) } });
    await (copy!.props.onClick as () => Promise<void>)();
    const fallback = render(preview);
    expect(fallback).toMatch(/role="status"[^>]*>[^<]*manually/);
    expect(fallback).not.toContain("CANARY");
  });

  it("switches migration tools with named buttons and keeps their form controls labelled", () => {
    const studio = createElement(MigrationStudio);
    const html = render(studio);
    expectLabels(html);
    expect(html).toMatch(new RegExp(`<textarea[^>]*maxlength="${MAX_IMPORT_BYTES}"`, "i"));
    expect(html).toMatch(/<button[^>]*aria-pressed="true"[^>]*aria-controls="provider-import"/);
    expect(html).toMatch(/<div id="cutover" hidden/);
    const toggle = ui.controls.find(({ props }) => props["aria-controls"] === "cutover");
    (toggle!.props.onClick as () => void)();
    const cutover = render(studio);
    expect(cutover).toMatch(/<button[^>]*aria-pressed="true"[^>]*aria-controls="cutover"/);
    expect(cutover).toMatch(/<div id="provider-import" hidden/);
    expect(cutover).not.toMatch(/<input[^>]*checked=""/);
  });

  it("prevents the browser from truncating an oversized paste into a different config", () => {
    const studio = createElement(MigrationStudio);
    render(studio);
    const paste = ui.controls.find(({ tag }) => tag === "textarea")!.props.onPaste as (event: unknown) => void;
    const preventDefault = vi.fn();
    const clipboardData = { getData: () => "é".repeat(MAX_IMPORT_BYTES / 2) };
    paste({ currentTarget: { value: "x", selectionStart: 0, selectionEnd: 0 }, clipboardData, preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(render(studio)).toMatch(/role="alert"[^>]*>[^<]*64 KiB/);
    paste({ currentTarget: { value: "x", selectionStart: 0, selectionEnd: 1 }, clipboardData, preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(render(studio)).not.toContain('role="alert"');
  });

  it("clears incompatible evidence when switching to an application cutover", () => {
    const studio = createElement(MigrationStudio);
    render(studio);
    const schema = ui.controls.find(({ tag, props }) =>
      tag === "label" && Array.isArray(props.children) && props.children.includes("Schema compatibility reviewed"));
    const [checkbox] = schema!.props.children as [{ props: { onChange: (event: unknown) => void } }, string];
    checkbox.props.onChange({ target: { checked: true } });
    expect(render(studio)).toMatch(/<input[^>]*checked=""/);
    const target = ui.controls.find(({ tag, props }) => tag === "select" && props.value === "postgres-to-supabase");
    (target!.props.onChange as (event: unknown) => void)({ target: { value: "app" } });
    const app = render(studio);
    expect(app).toContain("Service identity tested");
    expect(app).not.toMatch(/<input[^>]*checked=""/);
    expect(app).not.toContain("Transfer method");
  });

  it("opens blocking checks and presents labelled verification and rollback steps", () => {
    const book = generatePlaybook({ ...sampleProfile, rolesReady: false });
    const html = render(createElement(CutoverRunbook, { book }));
    expectLabels(html);
    expect(html).toMatch(/<details[^>]*open[^>]*><summary[^>]*><span[^>]*>blocker<\/span>/);
    expect(html).toContain("Rollback steps");
    expect(html.match(/type="checkbox"/g)).toHaveLength(book.verification.length);
  });
});

describe("fleet editor", () => {
  it.each([
    ["a damaged snapshot", JSON.stringify({ ...sampleFleet(), token: "CANARY" })],
    ["an oversized snapshot", " ".repeat(128 * 1024) + JSON.stringify(sampleFleet("homelab"))],
  ])("keeps %s out of the draft and browser exports", (_name, snapshot) => {
    vi.useFakeTimers();
    const storage = { getItem: vi.fn(() => snapshot), setItem: vi.fn() };
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", {
      requestAnimationFrame: (run: () => void) => setTimeout(run, 1), cancelAnimationFrame: clearTimeout,
      setInterval, clearInterval, setTimeout, clearTimeout,
    });
    const initialPlan = sampleFleet();
    const studio = createElement(FleetStudio, { scope: "alice", initialPlan });
    const first = render(studio);
    expectLabels(first);
    expect(first).toContain("Tailnet topology");
    expect(first).toContain('aria-label="Edit node mini"');
    expect(storage.getItem).not.toHaveBeenCalled();
    const cleanups = ui.effects.map((effect) => effect());
    vi.advanceTimersByTime(10);
    const restored = render(studio);
    expect(restored).toContain("saved fleet is invalid");
    expect(restored).not.toContain("CANARY");
    const key = "switchyard:fleet:v1:alice";
    expect(storage.getItem).toHaveBeenCalledExactlyOnceWith(key);
    expect(storage.setItem).not.toHaveBeenCalled();
    const save = ui.controls.find(({ tag, props }) =>
      tag === "button" && renderToStaticMarkup(props.children as ReactNode).includes("Save in browser"));
    (save!.props.onClick as () => void)();
    expect(storage.setItem).toHaveBeenCalledExactlyOnceWith(key, JSON.stringify(analyzeFleet(initialPlan).plan));
    for (const cleanup of cleanups) cleanup?.();
  });

  it("labels the inventory, heartbeat and capacity controls and caps hostname length", () => {
    const html = render(createElement(NodeEditor, { plan: sampleFleet(), selectedId: null, onChange: vi.fn() }));
    expectLabels(html);
    expect(html).toMatch(/<input[^>]*maxlength="253"[^>]*name="hostname"/i);
    expect(html).toContain("Last heartbeat");
  });

  it("rejects invalid ports and appends a new private route without changing the original", () => {
    const plan = { ...sampleFleet(), routes: [] };
    const onChange = vi.fn();
    const editor = createElement(PolicyEditor, { plan, onChange });
    const html = render(editor);
    expectLabels(html);
    expect(html).toContain("Route destination");
    expect(html).toContain("Grant destination");
    const data = new FormData();
    vi.stubGlobal("FormData", class { constructor() { return data; } });
    const submit = ui.controls.find(({ tag }) => tag === "form")!.props.onSubmit as (e: { preventDefault(): void }) => void;
    data.set("nodeId", "web");
    data.set("kind", "web");
    data.set("port", "65536");
    submit({ preventDefault: vi.fn() });
    expect(onChange).not.toHaveBeenCalled();
    expect(render(editor)).toContain('role="alert"');
    data.set("port", "8080");
    submit({ preventDefault: vi.fn() });
    expect(onChange).toHaveBeenCalledExactlyOnceWith({
      ...plan, routes: [{ nodeId: "web", kind: "web", port: 8080, public: false, hostname: "", tls: false }],
    });
    expect(plan.routes).toEqual([]);
  });

  it("replaces unsafe exports with a review action and labels every offered fix", () => {
    const report = analyzeFleet(sampleFleet("unsafe"));
    const html = render(createElement(Configurations, { configs: report.configs, review: vi.fn() }));
    expect(html).toContain("Review critical findings");
    expect(html).not.toContain("<pre");
    const findings = render(createElement(PolicyCheck, { report, onFix: vi.fn() }));
    expect(findings.match(/<button\b[^>]*aria-label=/g)).toHaveLength(report.findings.length);
  });
});
