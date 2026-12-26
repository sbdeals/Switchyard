import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AiNodeDialog } from "../components/AiNodeDialog";
import type { AiNode } from "./ai-node";
import { DEFAULT_AI_PLAN, type AiPlan } from "./ai-nodes/catalog";
import type { Service } from "./dokploy";

// Keep state across server renders and exercise the handlers on the real form.
type Control = { tag: string; props: Record<string, unknown> };
const ui = vi.hoisted(() => ({
  states: [] as unknown[], index: 0, controls: [] as Control[],
  change: vi.fn(), wired: vi.fn(), fetch: vi.fn(),
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState(initial: unknown) {
    const index = ui.index++;
    if (!(index in ui.states)) ui.states[index] = typeof initial === "function" ? initial() : initial;
    return [ui.states[index], (next: unknown) => { ui.states[index] = next; }];
  },
}));
vi.mock("react/jsx-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-runtime")>();
  const capture = (fn: typeof runtime.jsx): typeof runtime.jsx => (tag, props, key) => {
    if (typeof tag === "string") ui.controls.push({ tag, props: props as Record<string, unknown> });
    return fn(tag, props, key);
  };
  return { ...runtime, jsx: capture(runtime.jsx), jsxs: capture(runtime.jsxs) };
});

vi.mock("react/jsx-dev-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-dev-runtime")>();
  const jsxDEV: typeof runtime.jsxDEV = (tag, props, ...rest) => {
    if (typeof tag === "string") ui.controls.push({ tag, props: props as Record<string, unknown> });
    return runtime.jsxDEV(tag, props, ...rest);
  };
  return { ...runtime, jsxDEV };
});

const scope = { projectId: "project", environmentId: "prod" };
const saved: AiNode = {
  ...scope, id: "model", name: "Local", providerType: "ollama", endpointUrl: "http://localhost:11434",
  defaultModel: "llama3", connectedServiceIds: [], hasApiKey: true,
  lastProbe: { status: "degraded", checkedAt: "2026-01-02T00:00:00Z", latencyMs: 42, reachable: true,
    models: ["qwen"], error: "Default model not found.", hint: "Pick a loaded model." },
};
function render(node: AiNode | null = saved, canEdit = true, initialEnvironmentId?: string, initialPlan?: AiPlan) {
  ui.index = 0;
  ui.controls = [];
  return renderToStaticMarkup(createElement(AiNodeDialog, {
    node, canEdit, initialEnvironmentId, initialPlan, onClose: vi.fn(), onChange: ui.change, onWired: ui.wired,
    projects: [{ projectId: "project", name: "Demo", environments: [
      { environmentId: "prod", name: "Production" }, { environmentId: "dev", name: "Development" },
    ] }],
    services: [
      { ...scope, id: "app", name: "Worker", kind: "application" },
      { ...scope, id: "stack", name: "Dashboard", kind: "compose" },
      { ...scope, id: "db", name: "Database", kind: "database" },
      { ...scope, id: "test", name: "Foreign", kind: "application", environmentId: "test" },
      { ...scope, id: "other", name: "Unrelated", kind: "compose", projectId: "other" },
    ] as Service[],
  }));
}

function control(tag: string, prop: string, value: unknown) {
  const match = ui.controls.find((c) => c.tag === tag && c.props[prop] === value);
  expect(match).toBeDefined();
  return match!.props;
}
function change(props: Control["props"], target: object) {
  (props.onChange as (event: { target: object }) => void)({ target });
}
async function click(label: string) {
  (control("button", "children", label).onClick as () => void)();
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  ui.states = [];
  vi.stubGlobal("fetch", ui.fetch);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("AI node dialog", () => {
  it("opens a handoff as an editable draft without contacting a server or overwriting an existing node", () => {
    const plan = { ...DEFAULT_AI_PLAN, presetId: "loyal-6gb", turboQuant: true };
    const html = render(null, true, "prod", plan);
    expect(html).toContain("8GB Laptop");
    expect(html).toContain("patched llama.cpp");
    expect(html).toContain("TurboQuant requested");
    expect(control("input", "type", "url").value).toBe("http://host.docker.internal:8080/v1");
    expect(control("input", "value", "loyal-6gb").required).toBe(true);
    ui.states = [];
    render(saved, true, "prod", plan);
    expect(control("input", "type", "url").value).toBe(saved.endpointUrl);
    expect(ui.fetch).not.toHaveBeenCalled();
  });

  it("keeps plans separate until applied and clears prior credentials on a cloud handoff", async () => {
    render();
    change(control("input", "type", "password"), { value: "old-key" });
    render();
    await click("Choose hardware & privacy");
    render();
    change(control("input", "value", "tee"), { checked: true });
    expect(render()).toContain("independently verify");
    expect(control("input", "type", "url").value).toBe(saved.endpointUrl);
    expect(control("button", "type", "submit").disabled).toBe(true);
    await click("Use in connection");
    expect(render()).toContain("Replace or clear the key");
    expect(control("input", "type", "url").value).toBe("");
    expect(control("input", "type", "password").value).toBe("");
    expect(ui.fetch).not.toHaveBeenCalled();
  });

  it("filters by hardware, chooses a cache goal and saves only the selected metadata on explicit submit", async () => {
    render(null);
    await click("Choose hardware & privacy");
    render(null);
    change(control("select", "value", ""), { value: "8GB Laptop" });
    expect(render(null)).toContain("6.16GB GGUF");
    change(control("input", "type", "checkbox"), { checked: true });
    render(null);
    await click("Use in connection");
    render(null);
    expect(ui.fetch).not.toHaveBeenCalled();
    const plan = { ...DEFAULT_AI_PLAN, presetId: "loyal-6gb", turboQuant: true };
    ui.fetch.mockResolvedValueOnce(Response.json({ node: { ...saved, plan } }));
    const form = ui.controls.find(c => c.tag === "form")!;
    (form.props.onSubmit as (event: { preventDefault: () => void }) => void)({ preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(0);
    expect(ui.fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(ui.fetch.mock.calls[0][1].body)).toEqual({
      name: "Loyal 6GB", providerType: "openai-compatible", endpointUrl: "http://host.docker.internal:8080/v1",
      defaultModel: "loyal-6gb", fallbackModel: null, plan,
    });
  });

  it("carries over the selected environment and clears credentials on a destination change", () => {
    render(null, true, "dev");
    change(control("input", "type", "password"), { value: "dev-key" });
    render(null, true, "dev");
    change(control("select", "value", JSON.stringify(["project", "dev"])), { value: JSON.stringify(["project", "prod"]) });
    render(null, true, "dev");
    expect(control("input", "type", "password").value).toBe("");
  });

  it("does not substitute another project when the menu destination disappears", () => {
    expect(render(null, true, "removed")).toContain("Environment unavailable");
    expect(control("button", "type", "submit").disabled).toBe(true);
  });

  it.each([["input", "url", "https://different.example"], ["select", "ollama", "vllm"]])(
    "clears a typed key and stale probe models on %s %s changes", (tag, previous, next) => {
      render();
      change(control("input", "type", "password"), { value: "draft-key" });
      render();
      change(control(tag, tag === "input" ? "type" : "value", previous), { value: next });
      const html = render();
      expect(html).not.toContain("qwen");
      expect(control("input", "type", "password").value).toBe("");
      expect(control("button", "type", "submit").disabled).toBe(true);
      expect(html).toContain("Replace or clear the key");
      if (tag === "input") change(control("input", "type", "password"), { value: "replacement" });
      else change(control("input", "type", "checkbox"), { checked: true });
      render();
      expect(control("button", "type", "submit").disabled).toBe(false);
    },
  );

  it("starts with local Ollama and can switch presets without carrying credentials over", () => {
    const html = render(null);
    expect(html).toContain("Demo / Production");
    for (const label of ["Mac mini / Local Ollama", "Tailscale Peer", "Local Docker / vLLM", "LM Studio", "Cloud / OpenAI-Compatible"]) {
      expect(html).toContain(label);
    }
    expect(html).toContain("http://host.docker.internal:11434");
    change(control("input", "type", "password"), { value: "previous-key" });
    render(null);
    change(control("select", "data-autofocus", true), { value: "3" });
    expect(render(null)).toContain("http://host.docker.internal:1234/v1");
    expect(control("input", "type", "password").value).toBe("");
  });

  it("displays health, recommendations and editable same-environment services only", () => {
    const html = render();
    for (const text of ["Degraded", "42ms", "Pick a loaded model.", "qwen", "Worker", "Dashboard", "Clear key"]) {
      expect(html).toContain(text);
    }
    expect(html).not.toMatch(/Foreign|Unrelated|Database/);
    expect(control("input", "type", "password").value).toBe("");
    expect(render(saved, false)).not.toMatch(/Save changes|Clear key|Test Connection|Wire to Service|Delete AI Node/);
  });

  it("requires a review, masks credentials again in the UI and sends only approved options", async () => {
    render();
    change(control("select", "value", ""), { value: "app" });
    render();
    const preview = { variables: [{ key: "OPENAI_API_KEY", value: "private-value", secret: true, action: "add" }], revision: "review" };
    ui.fetch.mockImplementation(async () => Response.json({ preview, node: saved }));
    await click("Preview variables");
    expect(render()).toContain("Apply variables");
    const checkboxes = ui.controls.filter((c) => c.tag === "input" && c.props.type === "checkbox");
    change(checkboxes.at(-1)!.props, { checked: true });
    expect(render()).not.toContain("Apply variables");
    await click("Preview variables");
    const html = render();
    expect(html).toContain("••••••••");
    expect(html).not.toContain("private-value");
    await click("Apply variables");
    expect(ui.fetch.mock.calls.map(([, options]) => JSON.parse(options.body))).toEqual([
      { serviceId: "app", includeApiKey: false },
      { serviceId: "app", includeApiKey: true },
      { serviceId: "app", includeApiKey: true, revision: "review" },
    ]);
    expect(ui.wired).toHaveBeenCalledOnce();
    expect(render()).toContain("Deploy Worker");
  });
});
