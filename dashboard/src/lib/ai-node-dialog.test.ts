import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AiNodeDialog } from "../components/AiNodeDialog";
import { MotionProvider } from "../components/MotionProvider";
import type { AiNode } from "./ai-node";
import { DEFAULT_AI_PLAN, type AiPlan } from "./ai-nodes/catalog";
import type { Service } from "./dokploy";

// Keep state across server renders and exercise the handlers on the real form.
type Control = { tag: string; props: Record<string, unknown> };
const ui = vi.hoisted(() => ({
  states: [] as unknown[], index: 0, controls: [] as Control[],
  change: vi.fn(), wired: vi.fn(), fetch: vi.fn(), close: vi.fn(),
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
function render(node: AiNode | null = saved, canEdit = true, initialEnvironmentId?: string, initialPlan?: AiPlan, position?: AiNode["position"]) {
  ui.index = 0;
  ui.controls = [];
  const dialog = createElement(AiNodeDialog, {
    node, canEdit, initialEnvironmentId, initialPlan, position, onClose: ui.close, onChange: ui.change, onWired: ui.wired,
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
  });
  return renderToStaticMarkup(createElement(MotionProvider, null, dialog));
}

function control(tag: string, prop: string, value: unknown) {
  const match = ui.controls.find((c) => c.tag === tag && c.props[prop] === value);
  expect(match, `Expected ${tag} with ${prop}=${value}`).toBeDefined();
  return match!.props;
}
function change(props: Control["props"], target: object) {
  (props.onChange as (event: { target: object }) => void)({ target });
}
const cloud = "Cloud / ChatGPT & Hosted";
const local = "Self-Hosted / Local AI";

function button(label: string) {
  const match = ui.controls.find(c => c.tag === "button" && (c.props["aria-label"] ?? c.props.children) === label);
  expect(match, `Expected button "${label}"`).toBeDefined();
  return match!.props;
}
async function click(label: string) {
  (button(label).onClick as () => void)();
  await vi.advanceTimersByTimeAsync(0);
}
function choose(label: string, value: string) {
  change(control("select", "aria-label", label), { value });
  return render(null);
}
async function submit() {
  const form = ui.controls.find(c => c.tag === "form")!;
  (form.props.onSubmit as (event: { preventDefault: () => void }) => void)({ preventDefault: vi.fn() });
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  ui.states = [];
  vi.stubGlobal("location", new URL("https://dashboard.test"));
  vi.stubGlobal("fetch", ui.fetch);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("AI node dialog", () => {
  it("keeps credentials out of AI requests on an insecure dashboard and rejects Switchyard keys", async () => {
    render(null);
    await click(cloud);
    render(null);
    choose("Provider", "openai");
    change(control("input", "type", "password"), { value: "new-key" });
    render(null);
    vi.stubGlobal("location", new URL("http://dashboard.test"));
    await submit();
    expect(render(null)).toContain("Use HTTPS or a loopback dashboard");
    vi.stubGlobal("location", new URL("http://127.0.0.1:3001"));
    change(control("input", "type", "password"), { value: "sy_mcp_" + "a_b-".repeat(10) });
    render(null);
    await submit();
    expect(render(null)).toContain("Keep Switchyard credentials out of AI settings");
    expect(ui.fetch).not.toHaveBeenCalled();
  });

  it("starts with the destination and two keyboard-accessible choices only", async () => {
    const html = render(null);
    expect(html).toContain("Demo / Production");
    expect(html).toContain("Choose how to connect");
    for (const label of [cloud, local]) {
      expect(button(label)).toMatchObject({ type: "button", "aria-pressed": false });
    }
    expect(button(cloud)["data-autofocus"]).toBe(true);
    expect(html).not.toMatch(/Endpoint URL|host\.docker\.internal|Fallback model|Default model|API key|Advanced options|Choose hardware|type="submit"/);
    await submit();
    expect(ui.fetch).not.toHaveBeenCalled();
  });

  it("reveals hosted providers, guidance, a masked key and editable model suggestions before advanced settings", async () => {
    render(null);
    await click(cloud);
    const picker = render(null);
    expect(button(cloud)["aria-pressed"]).toBe(true);
    expect(picker).toContain("OpenAI / ChatGPT");
    expect(picker).toMatch(/Anthropic.*Gemini.*Verified TEE Confidential Cloud.*Tinfoil.*Maple.*PPQ.AI.*Custom OpenAI-compatible/);
    expect(picker).not.toMatch(/Endpoint URL|Default model|type="password"|Choose hardware/);
    const html = choose("Provider", "openai");
    expect(html).toContain("What to do next");
    expect(html).toContain("platform.openai.com/api-keys");
    expect(html).not.toMatch(/Endpoint URL|host\.docker\.internal|Fallback model|Choose hardware|>Name</);
    expect(button("Advanced options")["aria-expanded"]).toBe(false);
    expect(button("Connect").disabled).toBe(false);
    expect(control("input", "type", "password")).toMatchObject({ autoComplete: "new-password", required: true, value: "" });
    expect(control("input", "value", "gpt-5.4-mini").list).toBeTruthy();
    expect(html).toContain('value="gpt-5.4"');
    await click("Advanced options");
    const advanced = render(null);
    expect(button("Advanced options")["aria-expanded"]).toBe(true);
    expect(advanced).toMatch(/Name.*API protocol.*Endpoint URL.*Fallback model.*Choose hardware/);
    expect(control("input", "type", "url").value).toBe("https://api.openai.com/v1");
    change(control("input", "value", "OpenAI"), { value: "My assistant" });
    render(null);
    change(control("input", "type", "password"), { value: "first-key" });
    render(null);
    expect(choose("Provider", "anthropic")).toContain("Claude Console");
    expect(control("input", "type", "password").value).toBe("");
    change(control("input", "type", "password"), { value: "new-key" });
    render(null);
    expect(ui.fetch).not.toHaveBeenCalled();
    ui.fetch.mockResolvedValueOnce(Response.json({ node: saved }));
    await submit();
    expect(ui.fetch).toHaveBeenCalledOnce();
    expect(ui.fetch.mock.calls[0][0]).toBe("/api/ai-nodes?projectId=project&environmentId=prod");
    expect(ui.fetch.mock.calls[0][1].method).toBe("POST");
    expect(JSON.parse(ui.fetch.mock.calls[0][1].body)).toEqual({
      name: "My assistant", providerType: "anthropic-compatible", endpointUrl: "https://api.anthropic.com",
      defaultModel: "claude-sonnet-4-6", fallbackModel: null, apiKey: "new-key",
    });
  });

  it.each([
    ["gemini", "Gemini gateway", "gemini-3.1-flash-lite"],
    ["tee", "Verify the enclave attestation", ""],
    ["custom", "HTTPS base address", ""],
  ])("doesn't assume a destination for %s or accept a key before an address", async (id, hint, model) => {
    render(null);
    await click(cloud);
    render(null);
    const html = choose("Provider", id);
    expect(html).toContain(hint);
    expect(html).not.toMatch(/Endpoint URL|host\.docker\.internal|api\.openai\.com|Fallback model|Choose hardware/);
    expect(control("input", "type", "password").disabled).toBe(true);
    expect(control("input", "required", true).value).toBe(model);
    await submit();
    expect(render(null)).toContain("Enter a valid HTTP or HTTPS server address");
    expect(control("input", "type", "url").value).toBe("");
    change(control("input", "type", "url"), { value: "https://gateway.example/v1" });
    render(null);
    expect(control("input", "type", "password").disabled).toBe(false);
    expect(ui.fetch).not.toHaveBeenCalled();
  });

  it("discards credentials and provider-specific key instructions when the address changes", async () => {
    render(null);
    await click(cloud);
    render(null);
    choose("Provider", "openai");
    change(control("input", "type", "password"), { value: "openai-key" });
    render(null);
    await click("Advanced options");
    render(null);
    change(control("input", "type", "url"), { value: "https://different.example/v1" });
    render(null);
    await click("Advanced options");
    const html = render(null);
    expect(html).toContain("different.example");
    expect(html).not.toContain("platform.openai.com");
    expect(control("input", "type", "password").value).toBe("");
  });

  it("shows the runtime picker and optional planner first, then only the local address and model", async () => {
    render(null);
    await click(local);
    const picker = render(null);
    expect(button(local)["aria-pressed"]).toBe(true);
    for (const label of ["Mac mini / Local Ollama", "Tailscale Peer", "Local Docker / vLLM", "LM Studio", "MLX / Local Voice"]) {
      expect(picker).toContain(label);
    }
    expect(button("Choose hardware & privacy")["aria-expanded"]).toBe(false);
    expect(picker).not.toMatch(/Privacy goal|Endpoint URL|Fallback model|type="password"|Default model/);
    const html = choose("Machine / runtime", "ollama");
    expect(html).toMatch(/What to do next.*Start Ollama on your Mac or host/);
    expect(html).toContain("http://host.docker.internal:11434");
    expect(html).toContain("llama3.3:70b");
    expect(html).not.toMatch(/Fallback model|API key|>Name</);
    await click("Advanced options");
    expect(render(null)).toMatch(/Local Ollama.*Fallback model.*API key · Optional/);
    change(control("input", "type", "password"), { value: "previous-key" });
    render(null);
    await click("Advanced options");
    expect(render(null)).toContain("HTTP sends the key in plaintext");
    expect(choose("Machine / runtime", "lm-studio")).toContain("http://host.docker.internal:1234/v1");
    await click("Advanced options");
    render(null);
    expect(control("input", "type", "password").value).toBe("");
    change(control("input", "type", "password"), { value: "local-only" });
    render(null);
    await click(cloud);
    expect(render(null)).not.toContain("host.docker.internal");
    choose("Provider", "openai");
    expect(control("input", "type", "password").value).toBe("");
    expect(ui.fetch).not.toHaveBeenCalled();
  });

  it.each(["tee", "policy"] as const)("opens a %s handoff directly with no assumed cloud address or model", tier => {
    const html = render(null, true, "prod", { ...DEFAULT_AI_PLAN, tier });
    expect(button(cloud)["aria-pressed"]).toBe(true);
    expect(html).toContain("goal only");
    expect(html).toContain("This goal does not control where data goes");
    expect(html).not.toContain("host.docker.internal");
    expect(control("input", "type", "url").value).toBe("");
    expect(control("select", "aria-label", "Provider").value).toBe(tier === "tee" ? "tee" : "custom");
    expect(ui.controls.some(c => c.tag === "input" && c.props.list && c.props.required && c.props.value === "")).toBe(true);
    expect(ui.fetch).not.toHaveBeenCalled();
  });

  it("rejects a forged handoff before it can select a mode or address", () => {
    const forged = { ...DEFAULT_AI_PLAN, endpointUrl: "https://untrusted.example" };
    expect(render(null, true, "prod", forged)).not.toMatch(/Endpoint URL|untrusted.example|Default model/);
    expect(button(local)["aria-pressed"]).toBe(false);
  });

  it("retains the privacy goal and HTTPS requirement when choosing a provider after a cloud handoff", async () => {
    const plan = { ...DEFAULT_AI_PLAN, tier: "policy" as const };
    render(null, true, "prod", plan);
    const html = choose("Provider", "openai");
    expect(html).toContain("Policy Zero-Retention Cloud");
    await click("Advanced options");
    render(null);
    change(control("input", "type", "url"), { value: "http://gateway.example/v1" });
    render(null);
    await submit();
    expect(render(null)).toContain("Use an HTTPS address");
    expect(ui.fetch).not.toHaveBeenCalled();
    change(control("input", "type", "url"), { value: "https://gateway.example/v1" });
    render(null);
    ui.fetch.mockResolvedValueOnce(Response.json({ node: { ...saved, plan } }));
    await submit();
    expect(JSON.parse(ui.fetch.mock.calls[0][1].body).plan).toEqual(plan);
  });

  it("reopens invalid advanced fields and guards unsaved changes even after they are collapsed", async () => {
    render(null);
    await click(local);
    render(null);
    choose("Machine / runtime", "vllm");
    await click("Advanced options");
    render(null);
    change(control("input", "placeholder", "Optional"), { value: "invalid model" });
    render(null);
    await click("Advanced options");
    expect(render(null)).not.toContain("Fallback model");
    await submit();
    const html = render(null);
    expect(html).toContain('role="alert"');
    expect(html).toContain("Enter a fallback model ID");
    expect(button("Advanced options")["aria-expanded"]).toBe(true);
    expect(ui.fetch).not.toHaveBeenCalled();
    await click("Close AI node");
    expect(render(null)).toContain("Discard unsaved changes?");
    expect(ui.close).not.toHaveBeenCalled();
    await click("Discard");
    expect(ui.close).toHaveBeenCalledOnce();
  });

  it("preserves placement and optional fields, probes on creation and continues into Edit without remounting", async () => {
    render(null);
    await click(local);
    render(null);
    choose("Machine / runtime", "tailscale");
    await click("Advanced options");
    render(null);
    change(control("input", "placeholder", "Optional"), { value: "llama3" });
    render(null);
    change(control("input", "type", "password"), { value: "tailnet-key" });
    render(null);
    await click("Advanced options");
    const position = { x: 72, y: -123 };
    render(null, true, "prod", undefined, position);
    const node = {
      ...saved, name: "Tailscale Ollama", endpointUrl: "http://mac-mini.tailnet.ts.net:11434",
      defaultModel: "llama3.3:70b", fallbackModel: "llama3", position, lastProbe: undefined,
    };
    ui.fetch.mockResolvedValueOnce(Response.json({ node })).mockResolvedValueOnce(Response.json(saved.lastProbe));
    await submit();
    expect(JSON.parse(ui.fetch.mock.calls[0][1].body)).toEqual({
      name: node.name, providerType: "ollama", endpointUrl: node.endpointUrl,
      defaultModel: node.defaultModel, fallbackModel: "llama3", apiKey: "tailnet-key", position,
    });
    expect(ui.fetch.mock.calls[1][0]).toBe("/api/ai-nodes/model/probe?projectId=project&environmentId=prod");
    const updated = { ...node, lastProbe: saved.lastProbe };
    expect(ui.change).toHaveBeenLastCalledWith(updated);
    const html = render(updated);
    expect(html).not.toMatch(/Choose how to connect|tailnet-key/);
    expect(html).toMatch(/Self-Hosted.*Fallback model.*Clear key.*Save changes.*Degraded.*Wire to Service/);
    expect(button("Save changes").disabled).toBe(true);
  });

  it("opens a handoff as an editable draft without contacting a server or overwriting an existing node", () => {
    const plan = { ...DEFAULT_AI_PLAN, presetId: "loyal-6gb", turboQuant: true };
    const html = render(null, true, "prod", plan);
    expect(button(local)["aria-pressed"]).toBe(true);
    expect(html).not.toMatch(/Fallback model|type="password"/);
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
    await click(local);
    render(null);
    await click("Choose hardware & privacy");
    const planner = render(null);
    expect(planner).toMatch(/Inkling 2 Mini.*Qwen4-35B-A3B.*Loyal 6GB.*Caramel-2/);
    const hardware = ui.controls.find(c => c.tag === "select" && !c.props["aria-label"] && c.props.value === "");
    change(hardware!.props, { value: "8GB Laptop" });
    expect(render(null)).toContain("6.16GB GGUF");
    change(control("input", "type", "checkbox"), { checked: true });
    render(null);
    await click("Use in connection");
    render(null);
    expect(ui.fetch).not.toHaveBeenCalled();
    const plan = { ...DEFAULT_AI_PLAN, presetId: "loyal-6gb", turboQuant: true };
    ui.fetch.mockResolvedValueOnce(Response.json({ node: { ...saved, plan } }));
    await submit();
    expect(ui.fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(ui.fetch.mock.calls[0][1].body)).toEqual({
      name: "Loyal 6GB", providerType: "openai-compatible", endpointUrl: "http://host.docker.internal:8080/v1",
      defaultModel: "loyal-6gb", fallbackModel: null, plan,
    });
  });

  it("carries over the selected environment and clears credentials on a destination change", async () => {
    render(null, true, "dev");
    await click(cloud);
    render(null);
    choose("Provider", "openai");
    change(control("input", "type", "password"), { value: "dev-key" });
    render(null, true, "dev");
    change(control("select", "value", JSON.stringify(["project", "dev"])), { value: JSON.stringify(["project", "prod"]) });
    render(null, true, "dev");
    expect(control("input", "type", "password").value).toBe("");
  });

  it("does not substitute another project when the menu destination disappears", async () => {
    expect(render(null, true, "removed")).toContain("Environment unavailable");
    await click(local);
    render(null);
    choose("Machine / runtime", "ollama");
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

  it("displays health, recommendations and editable same-environment services only", () => {
    const html = render();
    for (const text of ["Degraded", "42ms", "Pick a loaded model.", "qwen", "Worker", "Dashboard", "Clear key"]) {
      expect(html).toContain(text);
    }
    expect(html).not.toMatch(/Foreign|Unrelated|Database/);
    expect(control("input", "type", "password").value).toBe("");
    expect(render(saved, false)).not.toMatch(/Save changes|Clear key|Test Connection|Wire to Service|Delete AI Node/);
  });

  it("opens hosted nodes directly and only sends null for explicit plan and key removals", async () => {
    const plan = { ...DEFAULT_AI_PLAN, tier: "tee" as const };
    const hosted = { ...saved, plan, endpointUrl: "https://verified.example/v1", providerType: "openai-compatible" as const };
    const html = render(hosted, true, undefined, DEFAULT_AI_PLAN);
    expect(html).toContain("Cloud / ChatGPT &amp; Hosted");
    expect(html).not.toContain("Choose how to connect");
    expect(control("input", "type", "url").value).toBe(hosted.endpointUrl);
    change(control("input", "value", "Local"), { value: "Renamed" });
    render(hosted);
    const renamed = { ...hosted, name: "Renamed" };
    ui.fetch.mockResolvedValueOnce(Response.json({ node: renamed }));
    await submit();
    expect(ui.fetch.mock.calls[0][1].method).toBe("PATCH");
    const first = JSON.parse(ui.fetch.mock.calls[0][1].body);
    expect(first).toMatchObject({ plan, name: "Renamed", endpointUrl: hosted.endpointUrl });
    expect(first).not.toHaveProperty("apiKey");
    expect(first).not.toHaveProperty("position");
    render(renamed);
    await click("Remove plan");
    render(renamed);
    change(control("input", "type", "checkbox"), { checked: true });
    render(renamed);
    ui.fetch.mockResolvedValueOnce(Response.json({ node: { ...renamed, hasApiKey: false, plan: undefined } }));
    await submit();
    expect(JSON.parse(ui.fetch.mock.calls[1][1].body)).toMatchObject({ plan: null, apiKey: null });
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
