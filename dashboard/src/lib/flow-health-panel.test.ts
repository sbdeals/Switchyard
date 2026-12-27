import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FlowHealthPanel, type FlowHealthHandle } from "../components/canvas/FlowHealthPanel";
import { aiCanvasGraph, buildCanvasFlow, type CanvasFlow } from "./canvas-flow";
import type { AiNode, AiProbe } from "./ai-node";
import type { Service } from "./dokploy";

// Retain state and exercise the rendered buttons with the dashboard's DOM-free
// Vitest setup. Both JSX runtimes are used by tests in this repository.
type Button = { onClick: () => void; disabled?: boolean };
const ui = vi.hoisted(() => ({
  index: 0,
  state: [] as boolean[],
  buttons: [] as Button[],
  keyDown: vi.fn(),
  focus: vi.fn(),
  onJump: vi.fn(),
  onSelectAi: vi.fn(),
  capture(type: unknown, props: unknown) {
    if (type === "button") this.buttons.push(props as Button);
    if (type === "div" && props && typeof props === "object" && "onKeyDown" in props) {
      this.keyDown = props.onKeyDown as typeof this.keyDown;
    }
  },
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: boolean) => {
    const i = ui.index++;
    return [ui.state[i] ?? initial, (next: boolean) => { ui.state[i] = next; }];
  },
  useRef: () => ({ current: { focus: ui.focus } }),
  useImperativeHandle: (ref: { current: FlowHealthHandle | null } | undefined, create: () => FlowHealthHandle) => {
    if (ref) ref.current = create();
  },
}));
vi.mock("react/jsx-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-runtime")>();
  const capture = (fn: typeof runtime.jsx): typeof runtime.jsx => (type, props, key) => {
    ui.capture(type, props);
    return fn(type, props, key);
  };
  return { ...runtime, jsx: capture(runtime.jsx), jsxs: capture(runtime.jsxs) };
});
vi.mock("react/jsx-dev-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-dev-runtime")>();
  const jsxDEV: typeof runtime.jsxDEV = (type, props, ...rest) => {
    ui.capture(type, props);
    return runtime.jsxDEV(type, props, ...rest);
  };
  return { ...runtime, jsxDEV };
});

const service = (name: string) => ({
  id: name, name, appName: name, kind: "compose", status: "done", projectName: "Demo", environmentName: "Test",
  runtime: { health: "running", running: 1, total: 1 }, domains: [], deployments: [],
} as Service);
const inbox = service("Intake");
const worker = service("AI worker");
const db = { ...service("Postgres"), status: "error", runtime: undefined } as Service;
const standalone = service("Standalone worker");
const remote = { ...service("Remote"), runtime: undefined };
const flow = buildCanvasFlow([inbox, worker, db, standalone, remote], {
  edges: [
    { source: inbox.id, target: worker.id, kind: "inferred" },
    { source: worker.id, target: db.id, kind: "reference", variables: ["DATABASE_URL"] },
  ],
  warnings: { [standalone.id]: [{ serviceName: "Missing", variable: "PORT", reason: "missing" }] },
});

function render(snapshot: CanvasFlow = flow, disabled = false) {
  ui.index = 0;
  ui.buttons = [];
  return renderToStaticMarkup(createElement(FlowHealthPanel, { flow: snapshot, onJump: ui.onJump, onSelectAi: ui.onSelectAi, disabled }));
}
function click(text: string) {
  const button = ui.buttons.find((props) => renderToStaticMarkup(createElement("button", props)).includes(text));
  expect(button).toBeDefined();
  button!.onClick();
}

function healthCounts(html: string) {
  const list = html.match(/<dl\b[^>]*>([\s\S]*?)<\/dl>/)?.[1] ?? "";
  return Array.from(list.matchAll(/<dt\b[^>]*>([^<]+)<\/dt>\s*<dd\b[^>]*>(\d+)<\/dd>/g),
    ([, label, count]) => [label, Number(count)]);
}

describe("Flow & Health", () => {
  beforeEach(() => {
    ui.state = [];
    ui.focus.mockClear();
    ui.onJump.mockClear();
    ui.onSelectAi.mockClear();
  });

  it("reveals and focuses Flowprint from the launcher even when already open", () => {
    const ref = { current: null as FlowHealthHandle | null };
    ui.index = 0;
    renderToStaticMarkup(createElement(FlowHealthPanel, { ref, flow, onJump: ui.onJump }));
    ref.current!.open();
    expect(render()).toContain("Flowprint");
    ref.current!.open();
    expect(render()).toContain("Missing.PORT");
    expect(ui.focus).toHaveBeenCalledTimes(2);
  });

  it("links the collapsed issue count to a keyboard-scrollable region and restores focus on Escape", () => {
    const closed = render();
    expect(closed).toContain('aria-label="Flow &amp; Health, 3 issues"');
    expect(closed).toContain('aria-expanded="false"');
    expect(closed).not.toContain("Missing.PORT");
    click("Flow &amp; Health");
    const open = render();
    expect(open).toContain('aria-expanded="true"');
    const id = open.match(/aria-controls="([^"]+)"/)?.[1];
    expect(open).toContain(`<section id="${id}" aria-label="Flow &amp; Health" tabindex="0"`);
    const event = { key: "Escape", preventDefault: vi.fn(), stopPropagation: vi.fn() };
    ui.keyDown(event);
    expect(event.stopPropagation).toHaveBeenCalledOnce();
    expect(ui.focus).toHaveBeenCalledOnce();
    expect(render()).toContain('aria-expanded="false"');
  });

  it("shows real counts, prioritized issues, typed hops and the service scope in each path", () => {
    render();
    click("Flow &amp; Health");
    const html = render();
    expect(html).toContain('aria-live="polite"');
    expect(healthCounts(html)).toEqual([["Healthy", 1], ["Degraded", 2], ["Error", 1], ["Idle", 1]]);
    expect(html.indexOf("Last deployment failed")).toBeLessThan(html.indexOf("Missing.PORT"));
    expect(html).toContain("Downstream dependency Postgres");
    expect(html).toMatch(/Inferred AI<\/span><span[^>]*>Healthy/);
    expect(html).toMatch(/Database<\/span><span[^>]*>Error/);
    expect(html).toContain("Standalone · Demo / Test");
    expect(html).toContain('aria-label="Standalone worker, Demo / Test, Worker');
    expect(html).toContain("missing runtime data");
    expect(html).toContain("live status unknown");
  });

  it("jumps directly from flags and nodes into the appropriate drawer tab and honors disabled selection", () => {
    render();
    click("Flow &amp; Health");
    render();
    click("Missing.PORT");
    click("Last deployment failed");
    click('aria-label="Intake,');
    expect(ui.onJump.mock.calls).toEqual([[standalone, "variables"], [db, "logs"], [inbox, "logs"]]);
    render(flow, true);
    expect(ui.buttons.slice(1).every((button) => button.disabled)).toBe(true);
  });

  it("allows more flags to be revealed, marks cycles and truncation, and updates as services change", () => {
    const services = Array.from({ length: 6 }, (_, i) => ({
      ...service(`Worker ${i}`), pendingChanges: { count: 1, revision: "new" },
    }));
    const graph = buildCanvasFlow(services, { edges: [
      { source: "Worker 0", target: "Worker 1", kind: "inferred" },
      { source: "Worker 1", target: "Worker 0", kind: "inferred" },
    ], warnings: {} });
    render(graph);
    click("Flow &amp; Health");
    const html = render({ ...graph, truncated: true });
    expect(html).toContain("Cycle · Demo / Test");
    expect(html).toContain("subset of paths");
    click("Show all");
    expect(render(graph)).toContain("Show fewer issues");
    click("1 change not deployed");
    expect(ui.onJump).toHaveBeenCalledWith(services[0], "settings");
    const empty = render(buildCanvasFlow([], { edges: [], warnings: {} }));
    expect(empty).toContain("No services in this view.");
    expect(empty).not.toContain("Needs attention");
    expect(empty).not.toContain("Service paths");
  });

  it("tracks live model probes in counts, flags and paths, with separate model and service jump targets", () => {
    const project = { projectId: "p", name: "Demo", environments: [{ environmentId: "e", name: "Test" }] };
    const app = { ...worker, projectId: "p", environmentId: "e" };
    const snapshot = (status?: AiProbe["status"]) => {
      const model: AiNode = {
        id: "mini", name: "Local mini", projectId: "p", environmentId: "e", providerType: "ollama",
        endpointUrl: "http://private-host:11434", defaultModel: "llama3", connectedServiceIds: [app.id], hasApiKey: true,
        lastProbe: status && {
          status, latencyMs: 42, reachable: status !== "offline", checkedAt: "2026-12-20T09:00:00Z", models: [],
        },
      };
      return buildCanvasFlow([app], { edges: [], warnings: {} }, aiCanvasGraph([model], [project], [app]));
    };
    render(snapshot("offline"));
    click("Flow &amp; Health");
    const failed = render(snapshot("offline"));
    expect(failed).toContain("Flow &amp; Health, 2 issues");
    expect(healthCounts(failed)).toEqual([["Healthy", 0], ["Degraded", 1], ["Error", 1], ["Idle", 0]]);
    expect(failed).toMatch(/AI<\/span><span[^>]*>Error/);
    expect(failed).toContain("AI probe · Offline (42ms)");
    expect(failed).not.toContain("private-host");
    click("Check the endpoint and credentials");
    click("Downstream dependency Local mini");
    expect(ui.onSelectAi).toHaveBeenCalledExactlyOnceWith("mini");
    expect(ui.onJump).toHaveBeenCalledExactlyOnceWith(app, "variables");
    render(snapshot("offline"), true);
    expect(ui.buttons.slice(1).every((button) => button.disabled)).toBe(true);

    expect(render(snapshot("degraded"))).toMatch(/AI<\/span><span[^>]*>Degraded/);
    const unknown = render(snapshot());
    expect(unknown).toMatch(/AI<\/span><span[^>]*>Idle/);
    expect(unknown).toContain("AI probe · Not checked");
    const recovered = render(snapshot("online"));
    expect(recovered).toMatch(/AI<\/span><span[^>]*>Healthy/);
    expect(recovered).not.toContain("Needs attention");
    click('aria-label="Local mini,');
    click('aria-label="AI worker,');
    expect(ui.onSelectAi).toHaveBeenLastCalledWith("mini");
    expect(ui.onJump).toHaveBeenLastCalledWith(app, "variables");
    expect(ui.onSelectAi).toHaveBeenCalledTimes(2);
    expect(ui.onJump).toHaveBeenCalledTimes(2);
  });
});
