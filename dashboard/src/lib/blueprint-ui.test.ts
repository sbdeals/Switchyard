import { Children, createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactFlowProps } from "@xyflow/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiNode } from "./ai-node";
import type { ApplyResult } from "./blueprint/types";
import type { DashboardBlueprintPreview } from "./blueprint-client";
import { BlueprintDialog } from "../components/BlueprintDialog";
import { CANVAS_POSITIONS_KEY } from "./canvas-layout";

// Keep hook updates across static renders and interact with the real handlers,
// as in api-error-clients.test.ts. Capture the diagram at React Flow's boundary.
type Control = { tag: string; props: Record<string, unknown> };
const ui = vi.hoisted(() => ({
  states: [] as unknown[], cursor: 0, controls: [] as Control[],
  effects: [] as (() => void | (() => void))[], graph: {} as ReactFlowProps,
  fetch: vi.fn(), refresh: vi.fn(), store: vi.fn(), copy: vi.fn(),
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => {
    const index = ui.cursor++;
    if (!(index in ui.states)) ui.states[index] = initial;
    return [ui.states[index], (next: unknown) => {
      ui.states[index] = typeof next === "function" ? next(ui.states[index]) : next;
    }];
  },
  useEffect: (effect: () => void | (() => void)) => { ui.effects.push(effect); },
}));
vi.mock("react/jsx-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-runtime")>();
  const capture = (fn: typeof runtime.jsx): typeof runtime.jsx => (type, props, key) => {
    if (typeof type === "string") ui.controls.push({ tag: type, props: props as Record<string, unknown> });
    return fn(type, props, key);
  };
  return { ...runtime, jsx: capture(runtime.jsx), jsxs: capture(runtime.jsxs) };
});
vi.mock("react/jsx-dev-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-dev-runtime")>();
  const jsxDEV: typeof runtime.jsxDEV = (type, props, ...rest) => {
    if (typeof type === "string") ui.controls.push({ tag: type, props: props as Record<string, unknown> });
    return runtime.jsxDEV(type, props, ...rest);
  };
  return { ...runtime, jsxDEV };
});
vi.mock("@/components/use-focus-trap", () => ({ useDialogFocus: () => undefined }));
vi.mock("@/components/service/primitives", () => ({ inputCls: "" }));
vi.mock("@/lib/workspace-refresh", () => ({ refreshWorkspace: ui.refresh }));
vi.mock("@xyflow/react", () => ({
  ReactFlow: (props: ReactFlowProps) => { ui.graph = props; return null; },
  Background: () => null, Controls: () => null, Position: { Left: "left", Right: "right" }, MarkerType: { ArrowClosed: "arrow" },
}));

const yaml = "version: 1\nname: Office";
const source = { type: "docker" as const, image: "nginx:alpine" };
const wire = { from: "web", to: "pg", label: "SQL", envVar: "DATABASE_URL" };
const positions = { web: { x: 0, y: 0 }, pg: { x: 340, y: 0 } };
const step = { action: "create" as const, label: "Create Postgres", resourceId: "pg" };
const result: ApplyResult = {
  ok: true, steps: [{ ...step, status: "success" }], postDeployNotes: ["Check DNS."],
  positions: { "db-id": positions.pg }, created: [{ id: "db-id", kind: "postgres", resourceId: "pg" }],
};
const preview: DashboardBlueprintPreview = {
  yaml, canApply: true,
  blueprint: {
    version: 1, name: "Office", description: "Private example", connections: [wire],
    inputs: [{ type: "secret", key: "TOKEN", label: "API token", required: true }],
    databases: [{ id: "pg", name: "Postgres", kind: "postgres" }],
    services: [{ id: "web", name: "Web", source, env: { TOKEN: "${{input.TOKEN}}" } }],
    postDeployNotes: ["Check DNS."],
  },
  plan: {
    resources: [
      { name: "Postgres", id: "pg", kind: "postgres", dockerImage: "postgres:16", position: positions.pg, env: [], domains: [] },
      { name: "Web", id: "web", kind: "application", role: "web", source, port: 80, position: positions.web,
        env: [{ key: "TOKEN", value: "<secret>", secret: true }], healthCheck: { path: "/ready", port: 80, intervalSeconds: 30 },
        domains: [{ host: "office.example", https: true }], volumes: [{ name: "data", mountPath: "/data" }] },
    ],
    generatedSecrets: [{ resourceId: "pg", key: "PASSWORD", bytes: 32, preview: "<generated-secret:32>" }],
    connections: [wire], positions, steps: [step], warnings: ["Check the endpoint."], missingInputs: [], readyToDeploy: true,
    postDeployNotes: result.postDeployNotes,
  },
};
const projects = [{ projectId: "p", name: "Demo", environments: [{ environmentId: "e", name: "Production" }] }];

let cleanup: (() => void)[] = [];
function render(targets = projects, aiNodes: AiNode[] = [], initialEnvironmentId?: string) {
  cleanup.forEach((dispose) => dispose());
  ui.cursor = 0;
  ui.controls = [];
  ui.effects = [];
  const markup = renderToStaticMarkup(createElement(BlueprintDialog, { projects: targets, aiNodes, initialEnvironmentId, onClose: vi.fn() }));
  cleanup = ui.effects.flatMap((effect) => effect() || []);
  return markup;
}
function button(label: string) {
  const match = ui.controls.find(({ tag, props }) => tag === "button" && (
    props["aria-label"] === label || Children.toArray(props.children as ReactNode).filter((child) => typeof child === "string").join("").trim() === label
  ));
  if (!match) throw new Error(`Missing button "${label}"`);
  return match.props as { disabled: boolean; onClick: () => void };
}
function change(tag: string, value: string) {
  const control = ui.controls.find((item) => item.tag === tag)!;
  (control.props.onChange as (e: { target: { value: string } }) => void)({ target: { value } });
}
const settle = () => vi.advanceTimersByTimeAsync(0);
async function generate(data = preview) {
  ui.fetch.mockResolvedValueOnce(Response.json(data));
  render();
  button("Inbound document pipeline + local AI").onClick();
  render();
  button("Preview blueprint").onClick();
  await settle();
}

beforeEach(() => {
  ui.states = [];
  vi.useFakeTimers();
  vi.stubGlobal("fetch", ui.fetch);
  vi.stubGlobal("window", {});
  vi.stubGlobal("navigator", { clipboard: { writeText: ui.copy } });
  vi.stubGlobal("localStorage", { getItem: () => '{"existing":{"x":5,"y":10}}', setItem: ui.store });
});
afterEach(() => {
  cleanup.forEach((dispose) => dispose());
  cleanup = [];
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe("Blueprint dialog", () => {
  it("keeps read-only previews exportable without allowing resource creation", async () => {
    await generate({ ...preview, canApply: false });
    expect(render()).toContain("Preview only");
    expect(button("Deploy Blueprint").disabled).toBe(true);
    button("Deploy Blueprint").onClick();
    expect(ui.fetch).toHaveBeenCalledOnce();
    button("Copy JSON").onClick();
    await settle();
    expect(ui.copy).toHaveBeenCalledOnce();
  });

  it("uses the latest role on every replan", async () => {
    await generate();
    render();
    ui.fetch.mockResolvedValueOnce(Response.json({ ...preview, canApply: false }));
    change("input", "changed");
    render();
    await vi.advanceTimersByTimeAsync(300);
    expect(render()).toContain("Preview only");
    expect(button("Deploy Blueprint").disabled).toBe(true);
  });

  it.each([
    [403, "forbidden", "Access denied."], [503, "unavailable", "Workspace unavailable."],
    [200, undefined, "Could not confirm workspace permissions."],
  ] as const)("drops obsolete previews when access cannot be confirmed (%s)", async (status, code, message) => {
    await generate();
    render();
    const response = status === 200 ? { ...preview, canApply: undefined } : { code, error: message };
    ui.fetch.mockResolvedValueOnce(Response.json(response, { status }));
    change("input", "private-input");
    render();
    await vi.advanceTimersByTimeAsync(300);
    const html = render();
    expect(html).toContain(message);
    expect(html).not.toMatch(/private-input|Copy JSON|Deploy Blueprint|office\.example/);
  });

  it("cancels an abandoned preview and ignores its late result", async () => {
    let resolve!: (response: Response) => void;
    ui.fetch.mockReturnValueOnce(new Promise<Response>((done) => { resolve = done; }));
    render();
    change("textarea", "A document manager");
    render();
    button("Preview blueprint").onClick();
    button("Preview blueprint").onClick();
    expect(ui.fetch).toHaveBeenCalledOnce();
    button("Close blueprint").onClick();
    expect(ui.fetch.mock.calls[0][1].signal.aborted).toBe(true);
    resolve(Response.json(preview));
    await settle();
    expect(render()).not.toContain("Deploy Blueprint");
  });

  it("masks secret-marked values even if a response includes an unredacted value", async () => {
    const unsafe = structuredClone(preview);
    unsafe.plan.resources[1].env[0].value = "unexpected-private-value";
    unsafe.plan.generatedSecrets[0].preview = "unexpected-generated-value";
    unsafe.blueprint.inputs[0].type = "string";
    await generate(unsafe);
    const html = render();
    expect(html).toContain('type="password" autoComplete="new-password"');
    expect(html).toContain("•••••••• secret");
    expect(html).toContain("&lt;generated-secret:32&gt;");
    expect(html).not.toContain("unexpected-");
  });

  it("preserves numeric input precision when updating and applying the plan", async () => {
    const numeric = structuredClone(preview);
    numeric.blueprint.inputs = [{ type: "number", key: "ACCOUNT", label: "Account number" }];
    await generate(numeric);
    render();
    ui.fetch.mockResolvedValueOnce(Response.json(numeric));
    change("input", "9007199254740993");
    render();
    await vi.advanceTimersByTimeAsync(300);
    render();
    ui.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ type: "done", result })));
    button("Deploy Blueprint").onClick();
    await settle();
    expect(ui.fetch).toHaveBeenCalledTimes(3);
    for (const [, request] of ui.fetch.mock.calls.slice(1)) {
      expect(JSON.parse(request.body).inputs.ACCOUNT).toBe("9007199254740993");
    }
  });

  it("starts with editable examples and only requests a preview", async () => {
    const html = render();
    expect(html).toContain('role="dialog" aria-modal="true"');
    expect(html).toContain("Home Jarvis + smart plugs + Plex");
    expect(html).not.toContain("Deploy Blueprint");
    await generate();
    expect(ui.fetch).toHaveBeenCalledExactlyOnceWith("/api/blueprints/generate", expect.objectContaining({
      method: "POST", body: expect.stringContaining("Mac Mini"),
    }));
    const review = render();
    for (const text of ["Blueprint preview", "Demo / Production", "DATABASE_URL", "https://office.example", "nginx:alpine",
      "Postgres", "/ready", "data → /data", "&lt;generated-secret:32&gt;", "Check DNS.", "Copy YAML", "Export JSON"]) {
      expect(review).toContain(text);
    }
    expect(ui.graph.nodes?.map((node) => node.position)).toEqual([positions.pg, positions.web]);
    expect(ui.graph.ariaLabelConfig?.["node.a11yDescription.keyboardDisabled"]).toContain("inspect the resource");
    expect(ui.graph.edges).toMatchObject([{ source: "web", target: "pg", label: "SQL", markerEnd: { type: "arrow" } }]);
    expect(button("Deploy Blueprint").disabled).toBe(false);
    render([]);
    expect(button("Deploy Blueprint").disabled).toBe(true);
  });

  it("selects a scoped project AI node and keeps its reviewed inputs during replanning and deployment", async () => {
    const node: AiNode = {
      id: "mini", projectId: "p", environmentId: "e", name: "Mac mini", providerType: "ollama",
      endpointUrl: "http://private-mini.local:11434", defaultModel: "llama3.3:70b", hasApiKey: true,
      connectedServiceIds: [],
    };
    const nodes = [node, { ...node, id: "other", name: "Hidden", projectId: "foreign" },
      { ...node, id: "gone", name: "Removed", environmentId: "gone" }];
    const target = { projectId: "p", environmentId: "e", aiNodeId: "mini" };
    const aiInputs = { OLLAMA_BASE_URL: node.endpointUrl, AI_MODEL: node.defaultModel };
    const bound = { ...preview, aiInputs, blueprint: { ...preview.blueprint, inputs: [
      ...preview.blueprint.inputs, { type: "url", key: "OLLAMA_BASE_URL", label: "Server" },
      { type: "string", key: "AI_MODEL", label: "Model" },
    ] } };
    const paint = () => render(projects, nodes);
    const html = paint();
    expect(html).toContain("Demo / Production · Mac mini");
    expect(html).not.toMatch(/Hidden|Removed/);
    button("Home Jarvis + smart plugs + Plex").onClick();
    change("select", node.id);
    expect(paint()).toContain(node.endpointUrl);
    ui.fetch.mockResolvedValueOnce(Response.json(bound));
    button("Preview blueprint").onClick();
    await settle();
    expect(JSON.parse(ui.fetch.mock.calls[0][1].body)).toEqual({ ...target, prompt: expect.any(String) });
    const review = paint();
    expect(review).toContain(node.defaultModel);
    expect(review).toContain(node.endpointUrl);
    expect(ui.controls.find(({ tag }) => tag === "select")!.props.disabled).toBe(true);
    expect(ui.controls.filter(({ tag, props }) => tag === "input" && props.readOnly)).toHaveLength(2);
    for (const changed of [[], [{ ...node, endpointUrl: "https://another.example" }], [{ ...node, defaultModel: "new-model" }]]) {
      expect(render(projects, changed)).toContain("AI node changed or is unavailable");
      expect(button("Deploy Blueprint").disabled).toBe(true);
      button("Deploy Blueprint").onClick();
      expect(ui.fetch).toHaveBeenCalledOnce();
    }
    paint();
    ui.fetch.mockResolvedValueOnce(Response.json(bound));
    change("input", "new-secret");
    paint();
    await vi.advanceTimersByTimeAsync(300);
    paint();
    ui.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ type: "done", result })));
    button("Deploy Blueprint").onClick();
    await settle();
    expect(ui.fetch.mock.calls.map(([url]) => url)).toEqual([
      "/api/blueprints/generate", "/api/blueprints/plan", "/api/blueprints/apply",
    ]);
    for (const [, request] of ui.fetch.mock.calls.slice(1)) {
      expect(JSON.parse(request.body)).toMatchObject({ ...target, inputs: { ...aiInputs, TOKEN: "new-secret" } });
      expect(request.body).not.toMatch(/sealedKey|hasApiKey/);
    }
  });

  it("keeps an Anthropic-compatible selection for imports and blocks incompatible generation", async () => {
    const node: AiNode = {
      id: "cluster", name: "Cluster", projectId: "p", environmentId: "e", providerType: "anthropic-compatible",
      endpointUrl: "https://cluster.test", defaultModel: "model-v2", connectedServiceIds: [], hasApiKey: false,
    };
    const paint = () => render(projects, [node]);
    paint();
    change("select", node.id);
    change("textarea", "A local assistant");
    expect(paint()).toContain("ANTHROPIC_BASE_URL");
    expect(button("Preview blueprint").disabled).toBe(true);
    button("Import JSON or YAML").onClick();
    paint();
    change("textarea", yaml);
    paint();
    ui.fetch.mockResolvedValueOnce(Response.json(preview));
    button("Preview blueprint").onClick();
    await settle();
    expect(ui.fetch.mock.calls[0][0]).toBe("/api/blueprints/plan");
    expect(JSON.parse(ui.fetch.mock.calls[0][1].body)).toEqual({
      blueprint: yaml, aiNodeId: node.id, projectId: "p", environmentId: "e",
    });
  });

  it("preselects the environment passed from the catalog while leaving unbound deployments editable", async () => {
    await generate();
    const targets = [...projects, { projectId: "second", name: "Other", environments: [{ environmentId: "dev", name: "Dev" }] }];
    render(targets, [], "dev");
    expect(ui.controls.find(({ tag }) => tag === "select")!.props).toMatchObject({ value: "dev", disabled: false });
    expect(button("Deploy Blueprint").disabled).toBe(false);
  });

  it("sends an explicit model endpoint only when describing a stack", async () => {
    render();
    change("input", "http://local.test/v1");
    await generate();
    expect(JSON.parse(ui.fetch.mock.calls[0][1].body).llm).toEqual({ url: "http://local.test/v1" });
    expect(render()).not.toContain("local.test");
  });

  it("keeps invalid YAML editable and presents the validation path", async () => {
    render();
    button("Import JSON or YAML").onClick();
    render();
    change("textarea", "version: 7");
    render();
    ui.fetch.mockResolvedValueOnce(Response.json({ error: "version: Expected version 1." }, { status: 400 }));
    button("Preview blueprint").onClick();
    await settle();
    expect(ui.fetch).toHaveBeenCalledExactlyOnceWith("/api/blueprints/plan", expect.objectContaining({
      method: "POST", body: JSON.stringify({ blueprint: "version: 7" }),
    }));
    const html = render();
    expect(html).toContain("version: 7");
    expect(html).toContain("version: Expected version 1.");
    expect(html).not.toContain("Deploy Blueprint");
  });

  it("locks deployment during input edits, ignores superseded plans and exports placeholders", async () => {
    await generate({ ...preview, plan: { ...preview.plan, missingInputs: ["TOKEN"], readyToDeploy: false } });
    expect(render()).toContain('type="password"');
    expect(button("Deploy Blueprint").disabled).toBe(true);
    let resolve!: (r: Response) => void;
    ui.fetch.mockReturnValueOnce(new Promise<Response>((done) => { resolve = done; }));
    change("input", "old");
    render();
    await vi.advanceTimersByTimeAsync(300);
    change("input", "private");
    ui.fetch.mockResolvedValueOnce(Response.json(preview));
    expect(render()).toContain("Updating preview");
    expect(button("Deploy Blueprint").disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(300);
    resolve(Response.json({ ...preview, plan: { ...preview.plan, readyToDeploy: false } }));
    await settle();
    render();
    expect(button("Deploy Blueprint").disabled).toBe(false);
    expect(ui.fetch.mock.calls[2][0]).toBe("/api/blueprints/plan");
    expect(JSON.parse(ui.fetch.mock.calls[2][1].body).inputs).toEqual({ TOKEN: "private" });
    button("Copy JSON").onClick();
    await settle();
    expect(JSON.parse(ui.copy.mock.calls[0][0])).toEqual(preview.blueprint);
    change("input", "edited");
    render();
    expect(button("Deploy Blueprint").disabled).toBe(true);
    ui.fetch.mockResolvedValueOnce(Response.json({ error: "Invalid token" }, { status: 400 }));
    await vi.advanceTimersByTimeAsync(300);
    expect(render()).toContain("Invalid token");
    expect(button("Deploy Blueprint").disabled).toBe(true);
  });

  it("streams progress, preserves other positions and refreshes without allowing duplicate deploys", async () => {
    await generate();
    render();
    let stream!: ReadableStreamDefaultController;
    ui.fetch.mockResolvedValueOnce(new Response(new ReadableStream({ start(controller) { stream = controller; } })));
    button("Deploy Blueprint").onClick();
    button("Deploy Blueprint").onClick();
    await settle();
    expect(ui.fetch).toHaveBeenCalledTimes(2);
    const [path, request] = ui.fetch.mock.calls[1];
    expect(path).toBe("/api/blueprints/apply");
    expect(request.headers.Accept).toBe("application/x-ndjson");
    expect(JSON.parse(request.body)).toEqual({
      blueprint: preview.blueprint, projectId: "p", environmentId: "e", autoDeploy: true, inputs: {},
    });
    const encoder = new TextEncoder();
    stream.enqueue(encoder.encode(JSON.stringify({ type: "step", step: { ...step, status: "running" } }) + "\n"));
    await settle();
    expect(render()).toContain("Create Postgres");
    expect(button("Close blueprint").disabled).toBe(true);
    const data = JSON.stringify({ type: "done", result: { ...result, steps: [
      { action: "deploy", label: "Deploy Postgres", resourceId: "pg", status: "success" },
    ] } });
    stream.enqueue(encoder.encode(data.slice(0, 10)));
    stream.enqueue(encoder.encode(data.slice(10)));
    stream.close();
    await settle();
    const html = render();
    expect(html).toContain("Deployment requested");
    expect(html).toContain("Requested");
    expect(html).not.toMatch(/>success<|color-ok/);
    expect(html).toContain("Check DNS.");
    expect(html).not.toContain("Deploy Blueprint");
    expect(ui.store).toHaveBeenCalledWith(CANVAS_POSITIONS_KEY, JSON.stringify({ existing: { x: 5, y: 10 }, ...result.positions }));
    expect(ui.refresh).toHaveBeenCalledOnce();
  });

  it("requires a destination among multiple environments and honors create-only mode", async () => {
    await generate();
    const targets = [...projects, { projectId: "other", name: "Other", environments: [{ environmentId: "dev", name: "Dev" }] }];
    render(targets);
    expect(button("Deploy Blueprint").disabled).toBe(true);
    change("select", "dev");
    const toggle = ui.controls.find(({ props }) => props.type === "checkbox")!;
    (toggle.props.onChange as (e: { target: { checked: boolean } }) => void)({ target: { checked: false } });
    render(targets);
    ui.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ type: "done", result })));
    button("Create resources").onClick();
    await settle();
    expect(JSON.parse(ui.fetch.mock.calls[1][1].body)).toMatchObject({ projectId: "other", environmentId: "dev", autoDeploy: false });
    expect(render(targets)).toContain("Resources created.");
  });

  it.each([
    [JSON.stringify({ type: "done", result: { ...result, ok: false, error: "Partial failure", rollback: ["Check pg before removal."] } }), "Check pg before removal."],
    ["truncated SECRET_SENTINEL", "Connection lost"],
  ])("shows safe failure or rollback details", async (data, message) => {
    await generate();
    render();
    ui.fetch.mockResolvedValueOnce(new Response(data));
    button("Deploy Blueprint").onClick();
    await settle();
    const html = render();
    expect(html).toContain(message);
    expect(html).not.toContain("SECRET_SENTINEL");
    expect(html).not.toContain("Deploy Blueprint");
    expect(ui.refresh).toHaveBeenCalledOnce();
  });
});
