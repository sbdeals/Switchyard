import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PendingChangesBanner } from "../components/service/PendingChangesBanner";
import type { Service } from "./dokploy";

const mocks = vi.hoisted(() => ({
  useState: vi.fn(), useRef: vi.fn(), useEffect: vi.fn(), useTransition: vi.fn(),
  database: vi.fn(), application: vi.fn(), compose: vi.fn(),
}));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState: mocks.useState,
  useRef: mocks.useRef,
  useEffect: mocks.useEffect,
  useTransition: mocks.useTransition,
}));
vi.mock("@/lib/client-actions", () => ({
  lifecycleAction: mocks.database,
  appLifecycleAction: mocks.application,
  composeLifecycleAction: mocks.compose,
}));

function service(kind: Service["kind"] = "compose"): Service {
  return {
    kind, id: "web", name: "Web", engine: "postgres", status: "done", deployments: [],
    pendingChanges: { count: 2, revision: "revision-1" },
  } as unknown as Service;
}

type Button = ReactElement<{ children: ReactNode; onClick: () => void; disabled?: boolean }>;
function button(tree: ReactNode, label: string): Button {
  const found: Button[] = [];
  function visit(node: ReactNode) {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!isValidElement<{ children?: ReactNode }>(node)) return;
    if (node.type === "button" && renderToStaticMarkup(node).includes(label)) found.push(node as Button);
    visit(node.props.children);
  }
  visit(tree);
  expect(found).toHaveLength(1);
  return found[0];
}

// Drive the real component's callbacks with persistent hooks, following the
// provider tests' DOM-free harness. No server action is executed by rendering.
function mount(initial = service()) {
  const states: unknown[] = [];
  const refs: { current: unknown }[] = [];
  const tasks: Promise<unknown>[] = [];
  let stateIndex = 0;
  let refIndex = 0;
  let transitionPending = false;
  let previousRequest: unknown;
  let cleanup: void | (() => void);
  mocks.useState.mockImplementation((initialValue: unknown) => {
    const index = stateIndex++;
    if (!(index in states)) states[index] = initialValue;
    return [states[index], (value: unknown) => { states[index] = value; }];
  });
  mocks.useRef.mockImplementation((initialValue: unknown) => {
    const index = refIndex++;
    return refs[index] ??= { current: initialValue };
  });
  mocks.useTransition.mockImplementation(() => [transitionPending, (run: () => Promise<void>) => {
    transitionPending = true;
    tasks.push(run().finally(() => { transitionPending = false; }));
  }]);
  mocks.useEffect.mockImplementation((run: () => void | (() => void), [request]: unknown[]) => {
    if (Object.is(previousRequest, request)) return;
    previousRequest = request;
    cleanup?.();
    cleanup = run();
  });
  return {
    render(next = initial) {
      stateIndex = refIndex = 0;
      return PendingChangesBanner({ service: next });
    },
    settle: () => Promise.all(tasks),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  mocks.database.mockResolvedValue({ ok: true });
  mocks.application.mockResolvedValue({ ok: true });
  mocks.compose.mockResolvedValue({ ok: true });
});
afterEach(() => vi.useRealTimers());

describe("pending changes controls", () => {
  it("Later keeps a discoverable count, and a new revision or reload restores the controls", () => {
    const ui = mount();
    button(ui.render(), "Later").props.onClick();
    let tree = ui.render();
    expect(renderToStaticMarkup(tree)).toContain("2 changes not deployed");
    expect(renderToStaticMarkup(tree)).not.toContain("Deploy changes");
    button(tree, "Show").props.onClick();
    tree = ui.render();
    expect(button(tree, "Deploy changes").props.disabled).toBe(false);
    button(tree, "Later").props.onClick();
    expect(button(ui.render({ ...service(), pendingChanges: { count: 3, revision: "revision-2" } }), "Deploy changes")).toBeDefined();
    expect(button(mount().render(), "Deploy changes")).toBeDefined();
    expect(mocks.compose).not.toHaveBeenCalled();
  });

  it.each(["application", "compose", "database"] as const)("explicitly deploys %s through its guarded lifecycle action", async (kind) => {
    const ui = mount(service(kind));
    const deploy = button(ui.render(), "Deploy changes");
    deploy.props.onClick();
    deploy.props.onClick();
    expect(button(ui.render(), "Requesting deploy…").props.disabled).toBe(true);
    const action = mocks[kind];
    expect(action).toHaveBeenCalledExactlyOnceWith(...(kind === "database" ? ["postgres", "web", "deploy"] : ["web", "deploy"]));
    await ui.settle();
    expect(button(ui.render(), "Deployment queued…").props.disabled).toBe(true);
    expect(renderToStaticMarkup(ui.render())).toContain("2 changes not deployed");
  });

  it("allows a retry after a failed deployment and clears only when server changes clear", async () => {
    const ui = mount();
    button(ui.render(), "Deploy changes").props.onClick();
    await ui.settle();
    ui.render();
    const failed = {
      ...service(),
      deployments: [{ deploymentId: "deploy-1", status: "error", createdAt: "2026-01-01T00:00:00Z" }],
    } as Service;
    expect(button(ui.render(failed), "Deploy changes").props.disabled).toBe(false);
    expect(renderToStaticMarkup(ui.render(failed))).toContain("2 changes not deployed");
    expect(ui.render({ ...failed, pendingChanges: undefined })).toBeNull();
  });

  it("releases the local queue wait if deployment history never appears", async () => {
    const ui = mount();
    button(ui.render(), "Deploy changes").props.onClick();
    await ui.settle();
    expect(button(ui.render(), "Deployment queued…").props.disabled).toBe(true);
    vi.advanceTimersByTime(30_000);
    expect(button(ui.render(), "Deploy changes").props.disabled).toBe(false);
  });

  it("shows reference-resolution errors accessibly and permits a retry", async () => {
    mocks.compose.mockResolvedValue({ ok: false, error: "Missing reference: database.PORT" });
    const ui = mount();
    button(ui.render(), "Deploy changes").props.onClick();
    await ui.settle();
    const tree = ui.render();
    expect(renderToStaticMarkup(tree)).toMatch(/role="alert"[^>]*>Missing reference: database.PORT/);
    expect(button(tree, "Deploy changes").props.disabled).toBe(false);
    expect(renderToStaticMarkup(tree)).toContain("2 changes not deployed");
  });

  it("does not expose an unexpected thrown error or lose pending changes", async () => {
    mocks.compose.mockRejectedValue(new Error("raw secret error"));
    const ui = mount();
    button(ui.render(), "Deploy changes").props.onClick();
    await ui.settle();
    const html = renderToStaticMarkup(ui.render());
    expect(html).toContain("Could not deploy changes. Try again.");
    expect(html).not.toContain("raw secret error");
    expect(html).toContain("2 changes not deployed");
  });
});
