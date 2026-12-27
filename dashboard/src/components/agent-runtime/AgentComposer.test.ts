import { Children, createElement, isValidElement, type ComponentProps, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSettings } from "@/lib/agent-runtime/preferences-types";
import type { ServiceContextNode, UnifiedContextSnapshot } from "@/lib/context-graph/types";
import { AgentComposer } from "./AgentComposer";
import { actionRequest } from "./agent-composer-actions";

interface Control {
  children?: ReactNode;
  "aria-label"?: string;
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
