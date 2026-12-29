import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectNode } from "@/agent/lib/dokploy";
import { ProjectsPanel } from "./ProjectsPanel";
import { QuickDeployMenu } from "./QuickDeployMenu";

const mocks = vi.hoisted(() => ({
  useState: vi.fn(), effects: [] as (() => void)[], still: true, work: [] as Promise<unknown>[],
  image: vi.fn(), project: vi.fn(), environment: vi.fn(),
}));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState: mocks.useState,
  useEffect: (effect: () => void) => { mocks.effects.push(effect); },
  useId: () => "id",
  useMemo: (make: () => unknown) => make(),
}));
vi.mock("@/agent/components/use-work", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/agent/components/use-work")>(),
  useWork: () => [false, (work: () => Promise<unknown>) => { mocks.work.push(work()); }],
  useStillOpen: () => () => () => mocks.still,
}));
vi.mock("@/agent/components/use-focus-trap", () => ({ useDialogFocus: () => vi.fn() }));
vi.mock("@/agent/components/DirtyGuard", () => ({ useGuardedNavigation: () => ({}) }));
vi.mock("@/agent/components/GithubDeployModal", () => ({ GithubDeployModal: () => null }));
vi.mock("@/agent/components/ProjectSettings", () => ({ ProjectSettings: () => null }));
vi.mock("@/agent/components/SharedVariablesPanel", () => ({ SharedVariablesPanel: () => null }));
vi.mock("@/agent/components/EnvironmentCompare", () => ({ EnvironmentCompare: () => null }));
vi.mock("@/agent/components/DuplicateEnvironmentForm", () => ({ DuplicateEnvironmentForm: () => null }));
vi.mock("@/agent/lib/client-actions", () => ({
  quickDeployImageAction: mocks.image, createProjectAction: mocks.project, createEnvironmentAction: mocks.environment,
}));

type Element = ReactElement<Record<string, unknown>>;
const elements = (node: ReactNode): Element[] => Array.isArray(node) ? node.flatMap(elements)
  : isValidElement<Record<string, unknown>>(node) ? [node, ...elements(node.props.children as ReactNode)] : [];

/** Runs a component with state that lasts, so that something can be typed and sent. */
function mount<P>(component: (props: P) => ReactNode, props: P) {
  const states: unknown[] = [];
  return () => {
    let index = 0;
    mocks.effects = [];
    mocks.useState.mockImplementation((initial: unknown) => {
      const at = index++;
      if (!(at in states)) states[at] = typeof initial === "function" ? initial() : initial;
      return [states[at], (next: unknown) => { states[at] = typeof next === "function" ? next(states[at]) : next; }];
    });
    return elements(component(props));
  };
}
const field = (tree: Element[], label: string) => {
  const { value, onChange, onKeyDown } = tree.find(({ props }) => props["aria-label"] === label)!.props as Record<string, (...args: unknown[]) => void>;
  return { value, type: (text: string) => onChange({ target: { value: text } }), enter: () => onKeyDown({ key: "Enter" }) };
};
const settled = () => Promise.all(mocks.work.splice(0));

const projects = [{ projectId: "home", name: "Home", environments: [{ environmentId: "live", name: "production", isDefault: true }] }] as unknown as ProjectNode[];

beforeEach(() => { vi.clearAllMocks(); mocks.still = true; mocks.work = []; });

describe("a new service", () => {
  const made = { onCreated: vi.fn(), onDeployed: vi.fn(), onMenuOpenChange: vi.fn() };
  const menu = () => mount(QuickDeployMenu, { projects, menuOpen: true, ...made });

  it("opens by itself for somebody who has waited for it", async () => {
    mocks.image.mockResolvedValue({ ok: true, id: "one" });
    const show = menu();
    field(show(), "Docker image").type("nginx");
    field(show(), "Docker image").enter();
    await settled();
    expect(made.onMenuOpenChange).toHaveBeenCalledExactlyOnceWith(false);
    expect(made.onDeployed).toHaveBeenCalledExactlyOnceWith("one");
    expect(field(show(), "Docker image").value).toBe("");
  });

  it("leaves a menu alone that was closed and opened again, and what is typed there now", async () => {
    mocks.image.mockResolvedValue({ ok: true, id: "one" });
    const show = menu();
    field(show(), "Docker image").type("nginx");
    field(show(), "Docker image").enter();
    mocks.still = false;
    field(show(), "Docker image").type("redis");
    await settled();
    expect(made.onCreated).toHaveBeenCalledExactlyOnceWith("one");
    expect(made.onMenuOpenChange).not.toHaveBeenCalled();
    expect(made.onDeployed).not.toHaveBeenCalled();
    expect(field(show(), "Docker image").value).toBe("redis");
  });

  it.each([true, false])("says in the menu what went wrong only to somebody who is still there (%s)", async (still) => {
    mocks.image.mockResolvedValue({ ok: false, error: "There is no such image." });
    const show = menu();
    field(show(), "Docker image").type("ngnix");
    field(show(), "Docker image").enter();
    mocks.still = still;
    await settled();
    expect(show().some(({ props }) => props.role === "alert")).toBe(still);
    expect(field(show(), "Docker image").value).toBe("ngnix");
  });
});

describe("a new project or environment", () => {
  const panel = () => mount(ProjectsPanel, { open: true, onClose: vi.fn(), projects, services: [], selectedProjectId: null });

  it.each([
    ["project", "New project name", mocks.project, ["Shop"]],
    ["environment", "New environment name", mocks.environment, ["home", "Shop"]],
  ])("keeps the typed name of a %s until there is one", async (_what, label, action, args) => {
    const show = panel();
    field(show(), label).type(" Shop ");
    action.mockResolvedValue({ ok: false, error: "This name is taken." });
    field(show(), label).enter();
    await settled();
    expect(field(show(), label).value).toBe(" Shop ");
    action.mockResolvedValue({ ok: true });
    field(show(), label).enter();
    await settled();
    expect(action.mock.calls).toEqual([args, args]);
    expect(field(show(), label).value).toBe("");
  });

  it("keeps a name that was typed while the last one was made", async () => {
    mocks.project.mockResolvedValue({ ok: true });
    const show = panel();
    field(show(), "New project name").type("Shop");
    field(show(), "New project name").enter();
    field(show(), "New project name").type("Garden");
    await settled();
    expect(field(show(), "New project name").value).toBe("Garden");
  });
});
