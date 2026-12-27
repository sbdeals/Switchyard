import { Children, createElement, isValidElement, type ComponentProps, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSettings } from "@/lib/agent-runtime/preferences-types";
import { getTool, toolCatalog } from "@/lib/agent-runtime/tools/catalog";
import type { ServiceContextNode, UnifiedContextSnapshot } from "@/lib/context-graph/types";
import { AgentComposer } from "./AgentComposer";
import { actionRequest } from "./agent-composer-actions";
import { directToolRequest, toolTargets } from "./agent-tool-form";

interface Control {
  children?: ReactNode;
  "aria-label"?: string;
  "aria-description"?: string;
  reactKey?: unknown;
  type?: string;
  disabled?: boolean;
  onClick?: (event?: { preventDefault(): void }) => void;
  onChange?: (event: { target: { value: string } }) => void;
  onSubmit?: (event: { preventDefault(): void }) => void;
  onKeyDown?: (event: object) => void;
}

// Keep state across the dashboard's server-rendered Vitest passes and exercise the actual handlers.
const ui = vi.hoisted(() => ({ values: [] as unknown[], index: 0, controls: [] as Control[] }));
vi.mock("react", async original => {
  function state(initial: unknown) {
    const index = ui.index++;
    if (!(index in ui.values)) ui.values[index] = initial;
    return [ui.values[index], (next: unknown) => { ui.values[index] = next; }];
  }
  return { ...await original<typeof import("react")>(), useState: state, useRef: (initial: unknown) => state({ current: initial })[0] };
});
vi.mock("react/jsx-runtime", async original => {
  const runtime = await original<typeof import("react/jsx-runtime")>();
  const capture = (fn: typeof runtime.jsx): typeof runtime.jsx => (type, props, key) => {
    if (typeof type === "string") ui.controls.push({ ...props as Control, reactKey: key });
    return fn(type, props, key);
  };
  return { ...runtime, jsx: capture(runtime.jsx), jsxs: capture(runtime.jsxs) };
});
vi.mock("react/jsx-dev-runtime", async original => {
  const runtime = await original<typeof import("react/jsx-dev-runtime")>();
  const jsxDEV: typeof runtime.jsxDEV = (type, props, ...rest) => {
    if (typeof type === "string") ui.controls.push({ ...props as Control, reactKey: rest[0] });
    return runtime.jsxDEV(type, props, ...rest);
  };
  return { ...runtime, jsxDEV };
});

const cursor = { graphRevision: "g", snapshotId: "s", viewId: "v", sequence: 1, policyRevision: "v1" };
const service: ServiceContextNode = {
  serviceId: "orders", name: "Orders", appName: "orders", environmentId: "prod", kind: "application",
  trust: "data-only", status: "error", health: "not-running", domains: [], dockerImage: null, sourceType: null,
  pending: { status: "unavailable", count: null }, deployments: [],
  envShape: [{ key: "TOKEN", scope: "project", isPresent: true, isSecretLikely: true, maskedPreview: "[REDACTED]" }],
};
const graph: UnifiedContextSnapshot = {
  ...cursor, cursor, scope: { projectId: "bakery", environmentId: "prod" }, asOf: "2026-01-01T00:00:00Z",
  services: [service], edges: [], logs: [], pendingChanges: service.pending,
};
const settings: AgentSettings = { name: "Friday", access: "ask", revision: "r1", canEdit: true };
const full: AgentSettings = { ...settings, access: "full", revision: "r2" };
const onTurn = vi.fn(async () => true);
const render = (props: Partial<ComponentProps<typeof AgentComposer>> = {}) => {
  ui.controls = [];
  ui.index = 0;
  return renderToStaticMarkup(createElement(AgentComposer, {
    graph, settings, projectName: "Bakery", environmentLabel: () => "Production", disabled: false,
    suggestedServiceIds: ["orders"], onTurn, ...props,
  }));
};
function labelText(children: ReactNode): string {
  return Children.toArray(children).map(child => {
    if (isValidElement<{ children?: ReactNode }>(child)) return labelText(child.props.children);
    return typeof child === "string" || typeof child === "number" ? String(child) : "";
  }).join("");
}

function control(label: string) {
  const item = ui.controls.find(c => c["aria-label"] === label || c.onClick &&
    labelText(c.children).trim() === label);
  if (!item) throw new Error(`Missing control ${label}`);
  return item;
}
const submit = () => ui.controls.find(c => c.onSubmit)!.onSubmit!({ preventDefault() {} });
const change = (label: string, value: string) => control(label).onChange!({ target: { value } });

beforeEach(() => {
  ui.values = [];
  onTurn.mockClear();
});

describe("Agent composer", () => {
  it("only submits typed text as an ask, even with full access and an imperative prompt", () => {
    expect(render({ settings: full })).toContain("Ask Friday about Bakery…");
    submit();
    control("Message to agent").onChange!({ target: { value: " Restart Orders now! " } });
    render({ settings: full });
    const press = control("Message to agent").onKeyDown!;
    const event = { key: "Enter", preventDefault: vi.fn(), nativeEvent: {}, currentTarget: { form: { requestSubmit: submit } } };
    press({ ...event, shiftKey: true });
    press({ ...event, nativeEvent: { isComposing: true } });
    press({ ...event, nativeEvent: { keyCode: 229 } });
    press({ ...event, repeat: true });
    expect(onTurn).not.toHaveBeenCalled();
    press(event);
    submit();
    expect(onTurn.mock.calls).toEqual([[{ kind: "ask", prompt: "Restart Orders now!" }]]);
  });

  it("prevents a Stop click from submitting the restored draft when Send reappears", async () => {
    const prompt = "Which services depend on Orders?";
    let cancel!: (sent: boolean) => void;
    onTurn.mockImplementationOnce(() => new Promise<boolean>(resolve => { cancel = resolve; }));
    render();
    control("Message to agent").onChange!({ target: { value: prompt } });
    render();
    submit();
    const event = { preventDefault: vi.fn() };
    const onStop = vi.fn(() => {
      expect(event.preventDefault).toHaveBeenCalledOnce();
      cancel(false);
      render();
    });
    expect(render({ disabled: true, onStop })).not.toContain("Send message");
    const stop = control("Stop");
    expect(stop.type).toBe("button");
    stop.onClick!(event);
    await Promise.resolve();
    expect(onStop).toHaveBeenCalledOnce();
    expect(render()).toContain(prompt);
    const send = control("Send message");
    expect(send.type).toBe("submit");
    // Chromium dispatches the form's default action after React commits the click.
    expect(stop.reactKey).not.toBe(send.reactKey);
    expect(onTurn.mock.calls).toEqual([[{ kind: "ask", prompt }]]);
  });

  it("requires a unique, current, in-scope suggestion and sends a review only once", () => {
    expect(render({ suggestedServiceIds: ["orders", "other"] })).not.toContain("Review restart");
    expect(render({ suggestedServiceIds: ["gone"] })).not.toContain("Review restart");
    expect(render({ graph: { ...graph, services: [{ ...service, environmentId: "dev" }] } })).not.toContain("Review restart");
    render();
    control("Message to agent").onChange!({ target: { value: "Unsent draft" } });
    render();
    const review = control("Review restart").onClick!;
    review();
    review();
    expect(onTurn.mock.calls).toEqual([[{ kind: "plan", action: "service.restart", targetServiceId: "orders" }]]);
  });

  it("shows a full access target and impact before the explicit action", () => {
    render({ settings: full });
    control("Restart Orders…").onClick!();
    const html = render({ settings: full });
    expect(html).toContain("Production");
    expect(html).toContain("Customers may briefly lose access.");
    expect(html).toContain("Runs immediately.");
    submit();
    expect(onTurn).not.toHaveBeenCalled();
    control("Restart Orders").onClick!();
    expect(onTurn.mock.calls).toEqual([[{
      kind: "plan", action: "service.restart", targetServiceId: "orders", runNow: true, settingsRevision: "r2",
    }]]);
  });

  it.each([{ ...settings, access: "read" as const }, { ...full, canEdit: false }])("keeps diagnosis available without writes", current => {
    expect(render({ settings: current })).not.toMatch(/restart/i);
    control("Agent actions").onClick!();
    expect(render({ settings: current })).not.toMatch(/restart|deploy|variable|template/i);
    expect(onTurn).not.toHaveBeenCalled();
    control("Diagnose issues").onClick!();
    expect(onTurn.mock.calls).toEqual([[{ kind: "diagnose" }]]);
  });

  it("resets a proposed deployment if access changes before submission", () => {
    render();
    control("Agent actions").onClick!();
    render();
    control("Deploy service").onClick!();
    render();
    expect(control("Review deployment").disabled).toBe(true);
    control("Target service").onChange!({ target: { value: "orders" } });
    render();
    expect(control("Review deployment").disabled).toBe(false);
    expect(render({ settings: full })).not.toMatch(/Runs immediately|Review deployment/);
    expect(onTurn).not.toHaveBeenCalled();
  });

  it("validates the variable name and sends only the selected shared reference", () => {
    render();
    control("Agent actions").onClick!();
    render();
    control("Set shared variable").onClick!();
    render();
    control("Target service").onChange!({ target: { value: "orders" } });
    expect(render()).toContain("project.TOKEN");
    control("Service variable name").onChange!({ target: { value: "AUTH=invalid" } });
    control("Shared variable").onChange!({ target: { value: "project.TOKEN" } });
    expect(render()).toContain("Keep the value private");
    expect(control("Review variable").disabled).toBe(true);
    control("Service variable name").onChange!({ target: { value: "AUTH" } });
    expect(render()).not.toContain("[REDACTED]");
    control("Review variable").onClick!();
    expect(onTurn.mock.calls).toEqual([[{
      kind: "plan", action: "env.update", targetServiceId: "orders", envKey: "AUTH", referenceScope: "project", referenceKey: "TOKEN",
    }]]);
  });

  it("keeps the template target explicit and separate from the chat form", () => {
    render({ settings: full });
    control("Agent actions").onClick!();
    render({ settings: full });
    control("Add template").onClick!();
    render({ settings: full });
    control("Dokploy template ID").onChange!({ target: { value: "two words" } });
    expect(render({ settings: full })).toContain("Use only letters");
    expect(control("Add template").disabled).toBe(true);
    control("Dokploy template ID").onChange!({ target: { value: "web-v2" } });
    expect(render({ settings: full })).toContain("Production");
    submit();
    expect(onTurn).not.toHaveBeenCalled();
    control("Add template web-v2").onClick!();
    expect(onTurn.mock.calls).toEqual([[{
      kind: "plan", action: "blueprint.apply", templateId: "web-v2", runNow: true, settingsRevision: "r2",
    }]]);
  });

  it.each([
    [{ action: "service.restart", serviceId: "orders" }, { action: "service.restart", targetServiceId: "orders" }],
    [{ action: "service.deploy", serviceId: "orders" }, { action: "service.deploy", targetServiceId: "orders" }],
    [{ action: "blueprint.apply", templateId: "web" }, { action: "blueprint.apply", templateId: "web" }],
    [{ action: "env.update", serviceId: "orders", envKey: "AUTH", reference: "project.TOKEN" },
      { action: "env.update", targetServiceId: "orders", envKey: "AUTH", referenceScope: "project", referenceKey: "TOKEN" }],
  ] as const)("builds one typed action with the current access level", (selected, expected) => {
    expect(actionRequest(graph, settings, selected)).toEqual({ kind: "plan", ...expected });
    expect(actionRequest(graph, full, selected)).toEqual({ kind: "plan", ...expected, runNow: true, settingsRevision: "r2" });
    expect(actionRequest(graph, { ...settings, access: "read" }, selected)).toBeUndefined();
  });

  it("rejects missing targets, shared values, unknown references and unscoped templates", () => {
    const variable = { action: "env.update", serviceId: "orders", envKey: "AUTH", reference: "project.TOKEN" } as const;
    expect(actionRequest(graph, full, { action: "service.deploy" })).toBeUndefined();
    expect(actionRequest(graph, full, { ...variable, envKey: "AUTH=secret" })).toBeUndefined();
    expect(actionRequest(graph, full, { ...variable, reference: "service.TOKEN" })).toBeUndefined();
    expect(actionRequest({ ...graph, scope: { projectId: "bakery" } }, full, { action: "blueprint.apply", templateId: "app" })).toBeUndefined();
  });
});

const running: ServiceContextNode = { ...service, health: "running" };
const database: ServiceContextNode = { ...running, kind: "database", name: "Primary", serviceId: "db", appName: "db", engine: "postgres" };
const liveGraph = { ...graph, services: [running, database] };

describe("Agent tools", () => {
  it.each(["codex-cli", "local-ollama"] as const)("shows all 57 tools and sends the unchanged command once with %s", async driverId => {
    const show = () => render({ settings: full, graph: liveGraph, driverId });
    show();
    change("Message to agent", "Keep this draft");
    control("Agent tools").onClick!();
    expect(show()).toContain("All (57)");
    for (const tool of toolCatalog) expect(control(tool.title).disabled).toBe(false);
    change("Search tools", "RUN_IN_APP");
    expect(show()).not.toContain("List apps");
    control("Run a shell command").onClick!();
    expect(show()).toContain("Runs immediately.");
    expect(control("Run command").disabled).toBe(true);
    change("App", "orders");
    expect(show()).toContain("Production");
    const command = "  pwd\nprintf 'two words'  ";
    change("Shell command", command);
    show();
    submit();
    expect(onTurn).not.toHaveBeenCalled();
    const run = control("Run command");
    expect(run.type).toBe("button");
    run.onClick!();
    run.onClick!();
    expect(onTurn.mock.calls).toEqual([[{ kind: "ask", tool: { name: "run_in_app", input: { app: "orders", command } } }]]);
    await Promise.resolve();
    expect(show()).toContain("Keep this draft");
    expect(show()).not.toContain("Run command");
  });

  it("combines category and text search and retains both when going back", () => {
    render();
    control("Agent tools").onClick!();
    render();
    change("Tool group", "Files");
    expect(render()).not.toContain("List apps");
    change("Search tools", "shell");
    expect(render()).toContain("No tools match");
    change("Search tools", "read file");
    render();
    control("Read a file").onClick!();
    render();
    control("Back to tools").onClick!();
    expect(render()).toContain("read file");
    expect(render()).not.toContain("List apps");
    control("Close tools").onClick!();
    expect(render()).not.toContain("Search tools");
    expect(onTurn).not.toHaveBeenCalled();
  });

  it("honors per-tool exceptions in both the quick actions and picker", () => {
    const custom: AgentSettings = { ...full, toolRules: {
      app_power: "deny", deploy_again: "ask", run_in_app: "ask", list_apps: "deny",
    } };
    const show = () => render({ settings: custom, graph: liveGraph });
    expect(show()).not.toContain("Restart");
    control("Agent actions").onClick!();
    expect(show()).not.toContain("Restart service");
    control("Deploy service").onClick!();
    expect(show()).toContain("Review deployment");
    expect(actionRequest(graph, custom, { action: "service.restart", serviceId: "orders" })).toBeUndefined();
    expect(actionRequest(graph, custom, { action: "service.deploy", serviceId: "orders" })).toEqual({
      kind: "plan", action: "service.deploy", targetServiceId: "orders",
    });
    expect(actionRequest(graph, { ...settings, toolRules: { app_power: "allow" } }, { action: "service.restart", serviceId: "orders" }))
      .toMatchObject({ runNow: true, settingsRevision: settings.revision });
    ui.values = [];
    show();
    control("Agent tools").onClick!();
    show();
    expect(control("List apps").disabled).toBe(true);
    expect(control("Start, stop or restart an app").disabled).toBe(true);
    control("Run a shell command").onClick!();
    expect(show()).not.toContain("Runs immediately");
    change("App", "orders");
    show();
    change("Shell command", "pwd");
    show();
    control("Review command").onClick!();
    expect(onTurn.mock.calls).toEqual([[{ kind: "ask", tool: { name: "run_in_app", input: { app: "orders", command: "pwd" } } }]]);
  });

  it("rejects stale permissions, ineligible shell targets, hidden commands and overlong pastes", () => {
    const input = { app: "orders", command: "pwd" };
    const denied: AgentSettings = { ...full, toolRules: { run_in_app: "deny" } };
    for (const current of [denied, { ...full, canEdit: false }, { ...full, revision: "" }]) {
      expect(directToolRequest(liveGraph, current, "run_in_app", input).request).toBeUndefined();
    }
    for (const services of [[service], [running, running], [running, { ...database, appName: running.appName }],
      [running, { ...database, name: " ORDERS " }],
      [{ ...running, environmentId: "other" }]]) {
      expect(directToolRequest({ ...graph, services }, full, "run_in_app", input).request).toBeUndefined();
    }
    for (const command of ["", " \t ", "pwd\u202E", "pwd\u2028", "pwd\0", "x".repeat(2001)]) {
      expect(directToolRequest(liveGraph, full, "run_in_app", { ...input, command }).request).toBeUndefined();
    }
    expect(toolTargets(liveGraph, "connect", "database", "orders")).toEqual([database]);
    expect(toolTargets(liveGraph, "connect", "database", "gone")).toEqual([]);
    expect(directToolRequest(liveGraph, full, "delete_project", { project: "other" }).request).toBeUndefined();
  });

  it("keeps credentials out of direct requests and accepts a shared reference", () => {
    for (const set of ['{"API_KEY":"1234"}', '{"PUBLIC":"https://x:y@host"}', '{"KEY":"secret"', '{"KEY":2}', '{"__proto__":"x"}']) {
      const result = directToolRequest(graph, full, "set_variables", { app: "orders", set });
      expect(result.request).toBeUndefined();
      expect(result.problem).not.toContain(set);
    }
    const reference = "$" + "{{project.TOKEN}}";
    const set = { API_KEY: reference };
    expect(directToolRequest(graph, full, "set_variables", { app: "orders", set: JSON.stringify(set) }).request?.tool?.input)
      .toEqual({ app: "orders", set });
    const secret = { app: "orders", name: "TOKEN", why: "Connect the app" };
    expect(directToolRequest(graph, full, "ask_for_secret", { ...secret, value: "private" }).request?.tool?.input).toEqual(secret);
    for (const command of ["echo token=private", "echo sk-proj-canary", "echo API_KEY%3Dprivate", "echo --password private"]) {
      expect(directToolRequest(liveGraph, full, "run_in_app", { app: "orders", command }).request).toBeUndefined();
    }
  });

  it("checks dependent fields without discarding zero or false", () => {
    for (const [name, values] of [
      ["save_owner_file", { file: "notes.txt", text: "new", copy_of: "old" }],
      ["set_variables", { app: "orders", set: "{}" }],
      ["restore_backup", { app: "db", with_database: "false" }],
      ["add_stack", { name: "web", file: "services: {}", port: "8000" }],
      ["tidy_owner_files", {}],
      ["ask_for_access", { to: "folder" }],
      ["home_switch", { on: "false" }],
      ["home_set", { device: "desk" }],
      ["films_play", { action: "play" }],
    ] as const) {
      const result = directToolRequest(liveGraph, full, name, values);
      expect(result.request).toBeUndefined();
      expect(result.problem).toBeTruthy();
    }
    expect(directToolRequest(graph, full, "home_switch", { on: "false", room: "Study" }).request?.tool?.input.on).toBe(false);
    expect(directToolRequest(graph, full, "home_set", { value: "0", device: "desk" }).request?.tool?.input.value).toBe(0);
  });

  it.each(toolCatalog.map(tool => tool.name))("builds the typed %s request from the generated controls", name => {
    const show = () => render({ settings: full, graph: liveGraph });
    const tool = getTool(name);
    show();
    control("Agent tools").onClick!();
    show();
    control(tool.title).onClick!();
    show();
    const input: Record<string, unknown> = {};
    const examples: Record<string, string> = {
      app: name === "restore_backup" ? "db" : "orders", database: "db", code: "123456", command: "pwd",
      project: "bakery", at: "15:30", currency: "USD", name: "DEMO", copy: "bk-" + "f".repeat(24),
    };
    for (const [field, property] of Object.entries(tool.input.properties)) {
      if (field === "copy_of" || field === "with_database" || (field === "project" && !tool.input.required?.includes(field))) continue;
      const widget = ui.controls.find(item => item["aria-description"] === property.description)!;
      if (field === "code") expect(widget.type).toBe("password");
      const value = property.enum?.[0] ?? examples[field] ?? ({
        object: { MODE: "production" }, array: ["OLD", "OLDER"], boolean: false, integer: 10, number: 0, string: "example",
      }[property.type]);
      const raw = Array.isArray(value) ? value.join("\n") : typeof value === "object" ? JSON.stringify(value) : String(value);
      widget.onChange!({ target: { value: raw } });
      input[field] = value;
      show();
    }
    expect(onTurn).not.toHaveBeenCalled();
    const run = control(name === "ask_for_secret" ? "Continue privately" : name === "run_in_app" ? "Run command" : "Run tool");
    expect(run.disabled).toBe(false);
    run.onClick!();
    expect(onTurn.mock.calls).toEqual([[{ kind: "ask", tool: { name, input } }]]);
  });
});
