import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectNode, Service } from "@/agent/lib/dokploy";
import { DeleteConfirmDialog } from "./DeleteConfirmDialog";
import { DuplicateEnvironmentForm } from "./DuplicateEnvironmentForm";
import { ProjectSettings } from "./ProjectSettings";
import { ProjectsPanel } from "./ProjectsPanel";
import { SharedVariableEditor, SharedVariablesPanel } from "./SharedVariablesPanel";

const mocks = vi.hoisted(() => ({
  useState: vi.fn(), effects: [] as (() => void)[], work: [] as Promise<unknown>[],
  navigate: vi.fn(), unsaved: vi.fn(), settings: vi.fn(), saved: vi.fn(async () => ({ ok: true })), look: vi.fn(),
}));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState: mocks.useState,
  useEffect: (effect: () => void) => { mocks.effects.push(effect); },
}));
vi.mock("@/agent/components/use-work", () => ({ useWork: () => [false, (work: () => Promise<unknown>) => { mocks.work.push(work()); }] }));
vi.mock("@/agent/components/use-focus-trap", () => ({ useDialogFocus: () => vi.fn() }));
vi.mock("@/agent/components/use-shared-variables", () => ({
  useSharedVariables: () => ({ variables: { project: "GREETING=hello\n", environment: "" } }),
}));
vi.mock("@/agent/components/DirtyGuard", () => ({
  useDirtyGuard: mocks.unsaved, useGuardedNavigation: () => ({ navigate: mocks.navigate }),
}));
vi.mock("@/agent/lib/client-actions", () => ({
  getProjectSettingsAction: mocks.settings, updateProjectAction: mocks.saved, renameEnvironmentAction: mocks.saved, whatGetsLostAction: mocks.look,
}));

type Element = ReactElement<Record<string, unknown>>;
const elements = (node: ReactNode): Element[] => Array.isArray(node) ? node.flatMap(elements)
  : isValidElement<Record<string, unknown>>(node) ? [node, ...elements(node.props.children as ReactNode)] : [];

/** Runs a component with state that lasts, so that something can be typed. */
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
const said = (node: ReactNode): string => Array.isArray(node) ? node.map(said).join("")
  : isValidElement<{ children?: ReactNode }>(node) ? said(node.props.children) : typeof node === "string" ? node : "";
const find = (tree: Element[], name: string) =>
  tree.find(({ type, props }) => props["aria-label"] === name || props.title === name || (type === "button" && said(props.children as ReactNode).trim() === name))!.props as Record<string, (event?: unknown) => void>;
const type = (tree: Element[], at: number, text: string) =>
  (tree.filter((element) => element.type === "input" || element.type === "textarea")[at].props.onChange as (event: unknown) => void)({ target: { value: text } });
const texts = (tree: Element[]) => tree.filter((element) => element.type === "input" || element.type === "textarea").map(({ props }) => props.value);
const unsaved = () => mocks.unsaved.mock.lastCall?.[1];

const home = {
  projectId: "home", name: "Home", description: "",
  environments: [{ environmentId: "live", name: "production", isDefault: true, services: [] }, { environmentId: "try", name: "try", isDefault: false, services: [] }],
};

beforeEach(() => { vi.clearAllMocks(); mocks.work = []; });

describe("the Projects window", () => {
  const onClose = vi.fn();
  const window = () => mount(ProjectsPanel, { open: true, onClose, projects: [home] as unknown as ProjectNode[], services: [], selectedProjectId: null });
  const allowed = () => { expect(mocks.navigate).toHaveBeenCalledOnce(); mocks.navigate.mock.calls[0][0](); };

  it("asks before it closes, however that is done", () => {
    const tree = window()();
    const close = find(tree, "Close projects").onClick;
    // The cross, the page behind it, and Escape.
    expect(tree.filter(({ props }) => props.onClick === close || props.onClose === close)).toHaveLength(3);
    close();
    expect(onClose).not.toHaveBeenCalled();
    allowed();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it.each([
    ["Shared variables for Home", () => SharedVariablesPanel, (tree: Element[]) => find(tree, "Back to projects").onClick],
    ["Project settings for Home", () => ProjectSettings, (tree: Element[]) => tree.find((element) => element.type === ProjectSettings)!.props.onBack],
    ["Duplicate try environment", () => DuplicateEnvironmentForm, (tree: Element[]) => tree.find((element) => element.type === DuplicateEnvironmentForm)!.props.onBack],
  ])("asks before it goes back from \"%s\"", (button, component, back) => {
    const show = window();
    const isOpen = () => show().some((element) => element.type === component());
    find(show(), button).onClick();
    (back(show()) as () => void)();
    expect(isOpen()).toBe(true);
    allowed();
    expect(isOpen()).toBe(false);
  });
});

describe("the settings of a project", () => {
  const settings = async () => {
    mocks.settings.mockResolvedValue({ ok: true, project: home });
    const show = mount(ProjectSettings, { projectId: "home", selectedProjectId: null, onBack: vi.fn(), onDeleted: vi.fn() });
    show();
    mocks.effects.forEach((effect) => effect());
    await Promise.resolve();
    find(show(), "Rename try environment").onClick();
    return show;
  };
  const send = async (tree: Element[], form: number) => {
    (tree.filter((element) => element.type === "form")[form].props.onSubmit as (event: unknown) => void)({ preventDefault: () => {} });
    await Promise.all(mocks.work.splice(0));
  };

  it("keeps what is typed in one form while the other is saved", async () => {
    const show = await settings();
    expect(unsaved()).toBe(false);
    type(show(), 0, "Our home");
    type(show(), 1, "Films and lights");
    type(show(), 2, "test");
    show();
    expect(unsaved()).toBe(true);

    mocks.settings.mockResolvedValue({ ok: true, project: { ...home, environments: [home.environments[0], { ...home.environments[1], name: "test" }] } });
    await send(show(), 1);
    expect(texts(show())).toEqual(["Our home", "Films and lights"]);
    expect(unsaved()).toBe(true);

    find(show(), "Rename test environment").onClick();
    type(show(), 2, "trial");
    mocks.settings.mockResolvedValue({ ok: true, project: { ...home, name: "Our home", description: "Films and lights", environments: [home.environments[0], { ...home.environments[1], name: "test" }] } });
    await send(show(), 0);
    expect(texts(show())).toEqual(["Our home", "Films and lights", "trial"]);
    expect(unsaved()).toBe(true);
  });
});

describe("before something with apps in it is deleted", () => {
  const bakery = { kind: "application", id: "bakery", name: "bakery", projectId: "home", environmentId: "try" };
  const loses = { ok: true, loses: { bakery: "What it has saved in /srv/orders" } };
  const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

  it("the page of the project says what goes with each app, and waits until that is known", async () => {
    mocks.settings.mockResolvedValue({ ok: true, project: { ...home, canDelete: true, environments: [home.environments[0], { ...home.environments[1], services: [bakery] }] } });
    let known: (value: unknown) => void = () => {};
    mocks.look.mockReturnValue(new Promise((resolve) => { known = resolve; }));
    const show = mount(ProjectSettings, { projectId: "home", selectedProjectId: null, onBack: vi.fn(), onDeleted: vi.fn() });
    show();
    mocks.effects.forEach((effect) => effect());
    await settle();
    find(show(), "Danger").onClick();
    type(show(), 0, "Home");
    const text = () => said(show().filter(({ type }) => type === "p").map(({ props }) => props.children as ReactNode));
    expect(text()).toContain("Looking for what they have saved");
    expect(find(show(), "Delete project").disabled).toBe(true);
    mocks.effects.forEach((effect) => effect());
    await settle();
    known(loses);
    await settle();
    expect(mocks.look).toHaveBeenLastCalledWith(["bakery"], "remove");
    expect(text()).toContain("Deleted with it: what it has saved in /srv/orders");
    expect(text()).not.toContain("Looking for what");
    expect(find(show(), "Delete project").disabled).toBe(false);
  });

  it("the question about an environment does, too", async () => {
    mocks.look.mockResolvedValue(loses);
    const show = mount(ProjectsPanel, { open: true, onClose: vi.fn(), projects: [home] as unknown as ProjectNode[], services: [bakery] as unknown as Service[], selectedProjectId: null });
    find(show(), "Delete environment").onClick();
    const question = () => show().find((element) => element.type === DeleteConfirmDialog)!.props;
    expect(question()).toMatchObject({ name: "try", looking: true });
    await settle();
    expect(question().looking).toBeFalsy();
    expect(question().impact).toContain("What “bakery” has saved in /srv/orders");
  });
});

describe("shared variables", () => {
  it("count as unsaved from the first letter of a new one, and are still there after a look at another environment", () => {
    const show = mount(SharedVariablesPanel, { project: home as unknown as ProjectNode });
    const editor = () => show().find((element) => element.type === SharedVariableEditor)!.props as unknown as Parameters<typeof SharedVariableEditor>[0];
    editor();
    expect(unsaved()).toBe(false);
    const first = mount(SharedVariableEditor, editor());
    type(first(), 0, "TOKEN");
    expect(texts(first())).toEqual(["TOKEN"]);
    show();
    expect(unsaved()).toBe(true);
    expect(texts(mount(SharedVariableEditor, editor())())).toEqual(["TOKEN"]);

    type(first(), 0, "");
    show();
    expect(unsaved()).toBe(false);
  });
});

describe("a copy of an environment", () => {
  it("counts as unsaved once something was chosen", () => {
    const show = mount(DuplicateEnvironmentForm, {
      project: home as unknown as ProjectNode, environmentId: "live", environmentName: "production", onBack: vi.fn(), onBusyChange: vi.fn(),
    });
    show();
    expect(unsaved()).toBe(false);
    type(show(), 0, "trial");
    show();
    expect(unsaved()).toBe(true);
  });
});
