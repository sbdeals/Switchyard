import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { AppBuildTab, AppDeployTab, AppSettingsTab, DeploymentsTab } from "@/components/service/AppTabs";
import { DeployTriggerSettings } from "@/components/service/DeployTriggerSettings";
import { ImageTagPicker } from "@/components/service/ImageTagPicker";
import { ResourceSettings } from "@/components/service/ResourceSettings";
import { ServiceDrawer } from "@/components/service/ServiceDrawer";
import type { Application, Database } from "./dokploy";

const mocks = vi.hoisted(() => ({
  useState: vi.fn(), useRef: vi.fn(), useEffect: vi.fn(), useDirtyGuard: vi.fn(), started: [] as unknown[],
}));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState: mocks.useState,
  useRef: mocks.useRef,
  useEffect: mocks.useEffect,
  useTransition: () => [false, (run: () => unknown) => mocks.started.push(run())],
  useCallback: (callback: unknown) => callback,
  useId: () => "service-forms-test",
}));
vi.mock("@/components/DirtyGuard", () => ({
  useDirtyGuard: mocks.useDirtyGuard,
  DirtyGuardScope: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/lib/client-actions", () => {
  const ok = async () => ({ ok: true });
  return {
    updateApplicationAction: ok, updateAppGitBranchAction: ok, saveAppBuildTypeAction: ok,
    setAppDockerSourceAction: ok, updateDatabaseAction: ok, updateResourcesAction: ok,
  };
});
vi.mock("@/app/deploy-trigger-actions", () => ({ updateDeployTriggersAction: async () => ({ ok: true }) }));
vi.mock("@/app/actions", () => ({}));
vi.mock("@/app/db-connect-actions", () => ({}));
vi.mock("@/app/deploy-actions", () => ({ deployOptionsAction: vi.fn() }));
vi.mock("@/app/compose-export-actions", () => ({ loadComposeExportAction: vi.fn() }));
vi.mock("@/components/use-shared-variables", () => ({ useSharedVariableKeys: () => null }));
vi.mock("@/components/use-focus-trap", () => ({ useDialogFocus: () => vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

type Element = ReactElement<Record<string, unknown>>;
type Component<P> = (props: P) => ReactNode;

function elements(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children as ReactNode)];
}

/** Runs a component with state that lasts, so that a form can be edited and saved. */
function mount<P>(component: Component<P>, props: P) {
  const states: unknown[] = [];
  const refs: { current: unknown }[] = [];
  return (now: P = props) => {
    let index = 0;
    let ref = 0;
    mocks.useRef.mockImplementation((current: unknown) => refs[ref++] ??= { current });
    mocks.useState.mockImplementation((initial: unknown) => {
      const at = index++;
      if (!(at in states)) states[at] = typeof initial === "function" ? initial() : initial;
      return [states[at], (next: unknown) => { states[at] = typeof next === "function" ? next(states[at]) : next; }];
    });
    return elements(component(now));
  };
}

/** A form that isn't exported, from the tab that shows it. */
function inside(tree: Element[], name: string): Component<Record<string, unknown>> {
  const found = tree.find((element) => typeof element.type === "function" && element.type.name === name);
  if (!found) throw new Error(`Missing ${name}`);
  return found.type as Component<Record<string, unknown>>;
}

const app = {
  kind: "application", id: "app", name: "shop", appName: "shop", sourceType: "git", buildType: "nixpacks", branch: "main",
  dockerImage: "nginx:1", watchPaths: [], autoDeploy: false, replicas: 1, restartPolicySwarm: null, deployments: [],
} as unknown as Application;
const image = { ...app, sourceType: "docker" } as Application;
const db = { kind: "database", id: "db", name: "orders", appName: "orders", engine: "redis", dockerImage: "redis:6", externalPort: null } as unknown as Database;

const drawer = () => mount(ServiceDrawer as Component<Record<string, unknown>>, {
  service: db, services: [db], onSelectService: vi.fn(), tab: "settings", sessionKey: "db", onTabChange: vi.fn(), onClose: vi.fn(),
})();
const field = (tree: Element[], at: number, value: string, type = "input") => {
  const input = tree.filter((element) => element.type === type)[at];
  (input.props.onChange as (event: unknown) => void)({ target: { value } });
};

const forms = [
  // A phone's keyboard adds a blank after a word.
  ["an app's name", () => AppSettingsTab, app, { name: "store" }, (tree: Element[]) => field(tree, 0, "store ")],
  ["an app's branch", () => inside(mount(DeploymentsTab as Component<Record<string, unknown>>, { app })(), "AutoDeployPanel"), app,
    { branch: "next" }, (tree: Element[]) => field(tree, 0, "next ")],
  ["an app's builder", () => inside(mount(AppBuildTab, { app })(), "BuildStrategyForm"), app,
    { buildType: "railpack" }, (tree: Element[]) => field(tree, 0, "railpack", "select")],
  ["an app's image", () => inside(mount(AppBuildTab, { app: image })(), "DockerSourceForm"), image,
    { dockerImage: "nginx:2" }, (tree: Element[]) => (tree.find((element) => "currentImage" in element.props)!.props.onChange as (image: string) => void)("nginx:2 ")],
  ["an app's replicas", () => inside(mount(AppDeployTab, { app })(), "ReplicasForm"), app,
    { replicas: 3 }, (tree: Element[]) => field(tree, 0, "3")],
  ["an app's restart policy", () => inside(mount(AppDeployTab, { app })(), "RestartPolicyForm"), app,
    { restartPolicySwarm: { Condition: "on-failure" } }, (tree: Element[]) => field(tree, 0, "on-failure", "select")],
  ["an app's limits", () => ResourceSettings, app,
    { cpuLimit: "1000000000", memoryLimit: null }, (tree: Element[]) => field(tree, 0, "1.0")],
  ["a repository's triggers", () => DeployTriggerSettings, app,
    { watchPaths: ["src/**"] }, (tree: Element[]) => field(tree, 0, " src/** ", "textarea")],
  ["a database's name", () => inside(drawer(), "SettingsTab"), db, { name: "cache" }, (tree: Element[]) => field(tree, 0, "cache ")],
  ["a database's port", () => inside(drawer(), "SettingsTab"), db, { externalPort: 6380 }, (tree: Element[]) => field(tree, 1, "6380")],
] as const;

describe("a form that has just been saved", () => {
  beforeEach(() => {
    mocks.useDirtyGuard.mockClear();
    mocks.started.length = 0;
  });

  it.each(forms)("doesn't count %s as unsaved while the page still has the old one", async (_, component, service, changed, edit) => {
    const props = (values: object) => ({ app: { ...service, ...values }, db: { ...service, ...values }, service: { ...service, ...values }, services: [], onClose: vi.fn(), onSelectService: vi.fn() });
    const render = mount(component() as Component<Record<string, unknown>>, props({}));
    const unsaved = () => mocks.useDirtyGuard.mock.lastCall?.[1];

    render();
    expect(unsaved()).toBe(false);
    edit(render());
    const tree = render();
    expect(unsaved()).toBe(true);

    const save = tree.find((element) => "onSave" in element.props)!;
    expect(save.props.disabled).toBe(false);
    (save.props.onSave as () => void)();
    render();
    expect(unsaved()).toBe(true);
    await Promise.all(mocks.started);
    render();
    expect(unsaved()).toBe(false);
    // Then the page gets the new one.
    render(props(changed));
    expect(unsaved()).toBe(false);
    // It has been changed back somewhere else.
    render(props({}));
    expect(unsaved()).toBe(true);
  });
});

describe("the list under an app's image", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("stays until a click next to it is over, because the form moves up without it", () => {
    const listeners = new Map<string, (event: { target: unknown }) => void>();
    vi.stubGlobal("window", {
      addEventListener: (type: string, listener: (event: { target: unknown }) => void) => listeners.set(type, listener),
      removeEventListener: (type: string) => listeners.delete(type),
    });
    mocks.useEffect.mockImplementation((run: () => void, on: unknown[]) => { if (on[0] === true) run(); });
    const render = mount(ImageTagPicker, { image: "nginx:1", currentImage: "nginx:1", onChange: vi.fn() });
    const input = () => render().find((element) => element.type === "input")!;
    const open = () => input().props["aria-expanded"];

    (input().props.onFocus as () => void)();
    expect(open()).toBe(true);
    const [root] = render();
    (root.props.ref as { current: unknown }).current = { contains: (node: unknown) => node === "list" };
    // The mouse is pressed on "Save changes": the field loses the focus.
    (root.props.onBlur as ((event: unknown) => void) | undefined)?.({ currentTarget: { contains: () => false }, relatedTarget: null });
    expect(open()).toBe(true);
    listeners.get("click")!({ target: "list" });
    expect(open()).toBe(true);
    listeners.get("click")!({ target: "Save changes" });
    expect(open()).toBe(false);
  });
});
