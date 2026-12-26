import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Service } from "./dokploy";
import { setSessionExpired } from "./session-expiry";
import { Workspace } from "../components/Workspace";
import { CommandPalette } from "../components/CommandPalette";
import { BulkActionDialog } from "../components/BulkActionDialog";
import { FlowCanvas } from "../components/canvas/FlowCanvas";
import { ProjectsPanel } from "../components/ProjectsPanel";
import { ServiceDrawer } from "../components/service/ServiceDrawer";
import { AgentWorkbench } from "../components/agent-runtime/AgentWorkbench";
import { WireBusInspector } from "../components/wire-bus/WireBusInspector";

const mocks = vi.hoisted(() => ({
  useState: vi.fn(),
  useEffect: vi.fn(),
  useServiceDeeplink: vi.fn(),
  navigate: vi.fn(),
  close: vi.fn(),
  refreshWorkspace: vi.fn(),
  accessDenied: false,
}));
vi.mock("@/lib/workspace-refresh", () => ({ refreshWorkspace: mocks.refreshWorkspace }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/docker", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/docker")>()), listVolumeDiskUsage: vi.fn(async () => null) }));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState: mocks.useState,
  useMemo: <T,>(factory: () => T) => factory(),
  useCallback: <T,>(callback: T) => callback,
  useRef: <T,>(value: T) => ({ current: value }),
  useSyncExternalStore: <T,>(_subscribe: unknown, snapshot: () => T) => snapshot(),
  useEffect: mocks.useEffect,
}));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock("@/components/use-service-deeplink", () => ({ useServiceDeeplink: mocks.useServiceDeeplink }));
vi.mock("@/components/DirtyGuard", () => ({
  DirtyGuardProvider: () => null,
  useGuardedNavigation: () => ({ navigate: mocks.navigate }),
}));
vi.mock("@/components/ServiceCard", () => ({ ServiceCard: () => null }));
vi.mock("@/components/QuickDeployMenu", () => ({ QuickDeployMenu: () => null }));
vi.mock("@/components/ProjectsPanel", () => ({ ProjectsPanel: () => null }));
vi.mock("@/components/canvas/FlowCanvas", () => ({ FlowCanvas: () => null }));
vi.mock("@/components/service/ServiceDrawer", () => ({ ServiceDrawer: () => null }));
vi.mock("@/components/use-workspace-polling", () => ({
  useWorkspacePolling: (initial: object) => ({ ...initial, accessDenied: mocks.accessDenied }),
}));
vi.mock("@/components/DeployNotifications", () => ({ DeployNotifications: () => null }));
vi.mock("@/components/ActivityPanel", () => ({ ActivityPanel: () => null }));
vi.mock("@/components/KeyboardShortcuts", () => ({ KeyboardShortcuts: () => null }));
vi.mock("@/components/ProjectLogs", () => ({ ProjectLogs: () => null }));
vi.mock("@/components/BulkActionDialog", () => ({ BulkActionDialog: () => null }));

type Element = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
function elements(node: ReactNode): Element[] {
  return Children.toArray(node).flatMap((child) => {
    if (!isValidElement(child)) return [];
    const element = child as Element;
    return [element, ...elements(element.props.children)];
  });
}
const service = { id: "app", name: "app", appName: "app", status: "running", projectId: "project", kind: "application" } as Service;

function mount() {
  const states: unknown[] = [];
  let index = 0;
  let changed = false;
  const drawer = {
    service: service as Service | null,
    tab: "variables", scope: "editor-session", close: mocks.close,
    selectTab: vi.fn(), open: vi.fn(), onDeployed: vi.fn(), notFound: false,
  };
  mocks.useServiceDeeplink.mockReturnValue(drawer);
  mocks.useState.mockImplementation((initial: unknown) => {
    const key = index++;
    if (!(key in states)) states[key] = typeof initial === "function" ? (initial as () => unknown)() : initial;
    return [states[key], (next: unknown) => {
      if (typeof next === "function") next = next(states[key]);
      if (!Object.is(states[key], next)) changed = true;
      states[key] = next;
    }];
  });

  function render() {
    let tree: ReactNode;
    let renders = 0;
    do {
      if (++renders > 10) throw new Error("Workspace did not settle");
      index = 0;
      changed = false;
      const wrapper = Workspace({
        services: [service], projects: [{ projectId: "project", name: "Shop", environments: [] }],
        graph: { edges: [], warnings: {} }, userId: "viewer", notificationScope: "viewer",
      });
      const content = wrapper.props.children;
      tree = content.type(content.props);
    } while (changed);
    const nodes = elements(tree);
    return {
      nodes,
      canvas: nodes.find((node) => node.type === FlowCanvas)?.props as Parameters<typeof FlowCanvas>[0],
      projects: nodes.find((node) => node.type === ProjectsPanel)?.props,
      palette: nodes.find((node) => node.type === CommandPalette)?.props as Parameters<typeof CommandPalette>[0] | undefined,
      control: (name: string) => nodes.find((node) => Children.toArray(node.props.children).includes(" " + name))!.props,
      serviceDrawer: nodes.find((node) => node.type === ServiceDrawer)!.props,
      openProjects: nodes.find((node) => node.type === "button" &&
        Children.toArray(node.props.children).includes(" Projects"))!.props.onClick as () => void,
      refresh: nodes.find((node) => node.type === "button" &&
        elements(node.props.children).some((child) => child.props.children === "Refresh"))!.props.onClick as () => void,
    };
  }
  return { drawer, render };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.accessDenied = false;
});

describe("palette integration", () => {
  afterEach(() => vi.unstubAllGlobals());

  function launch() {
    const ui = mount();
    const subscribe = vi.fn();
    vi.stubGlobal("document", { hidden: true, addEventListener: subscribe });
    vi.stubGlobal("window", { addEventListener: vi.fn() });
    expect(ui.render().palette).toBeUndefined();
    for (const [effect] of mocks.useEffect.mock.calls) effect();
    const keydown = subscribe.mock.calls.find(([event]) => event === "keydown")?.[1];
    const event = { key: "k", metaKey: true, preventDefault: vi.fn() };
    keydown(event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    return ui;
  }

  it("opens globally, guards tab changes and drops palette results when the session loses access", () => {
    const ui = launch();
    expect(ui.render().palette?.selected).toBe(service);
    ui.render().palette?.onSelect({ kind: "service", service, tab: "settings" });
    expect(ui.drawer.open).not.toHaveBeenCalled();
    mocks.navigate.mock.calls[0][0]();
    expect(ui.drawer.open).toHaveBeenCalledWith(service.id, "settings");
    mocks.accessDenied = true;
    expect(ui.render().palette).toBeUndefined();
    mocks.accessDenied = false;
    expect(ui.render().palette).toBeUndefined();
  });

  it("requires confirmation for lifecycle commands and uses guarded full navigation for platform destinations", () => {
    const ui = launch();
    const assign = vi.fn();
    vi.stubGlobal("window", { location: { assign } });
    const palette = ui.render().palette!;
    palette.onSelect({ kind: "platform", path: "/ops" });
    expect(assign).not.toHaveBeenCalled();
    mocks.navigate.mock.calls[0][0]();
    expect(assign).toHaveBeenCalledWith("/ops");
    palette.onSelect({ kind: "lifecycle", action: "restart", service });
    const confirmation = () => ui.render().nodes.find((node) => node.type === BulkActionDialog)?.props;
    expect(confirmation()).toBeUndefined();
    mocks.navigate.mock.calls[1][0]();
    expect(confirmation()).toMatchObject({ action: "restart", services: [service] });
  });
});

describe("unified project tools", () => {
  it.each([
    ["Agent Workbench", AgentWorkbench],
    ["Wire Bus", WireBusInspector],
  ] as const)("guards opening %s and drops its state on access loss", (label, component) => {
    const ui = mount();
    const opened = () => ui.render().nodes.some(node => node.type === component);
    (ui.render().control(label).onClick as () => void)();
    expect(opened()).toBe(false);
    expect(mocks.close).not.toHaveBeenCalled();
    mocks.navigate.mock.calls[0][0]();
    expect(mocks.close).toHaveBeenCalledOnce();
    expect(opened()).toBe(true);
    mocks.accessDenied = true;
    expect(opened()).toBe(false);
    expect(ui.render().control(label).disabled).toBe(true);
    expect(ui.render().canvas).toBeUndefined();
    mocks.accessDenied = false;
    expect(opened()).toBe(false);
    expect(ui.render().control(label).disabled).toBe(false);
  });

  it("keeps project tools in Replay and clears its inputs when a workspace poll denies access", () => {
    const ui = mount();
    (ui.render().control("Replay").onClick as () => void)();
    const replay = () => ui.render().nodes.find(node => Object.hasOwn(node.props, "accessDenied"))!.props;
    expect(replay().services).toEqual([service]);
    expect(ui.render().control("Wire Bus")).toBeDefined();
    expect(ui.render().control("Agent Workbench")).toBeDefined();
    expect(ui.render().nodes.some(node => node.props["aria-label"] === "Search services")).toBe(false);
    mocks.accessDenied = true;
    expect(replay()).toMatchObject({ services: [], projects: [], graph: { edges: [], warnings: {} }, accessDenied: true });
  });
});

describe("project settings in the deep-linked workspace", () => {
  it.each(["variables", "logs", "settings"] as const)("guards flow selection and jumps directly to %s", (tab) => {
    const ui = mount();
    ui.drawer.service = null;
    ui.render().canvas.onSelect(service, tab);
    expect(ui.drawer.open).not.toHaveBeenCalled();
    expect(ui.render().canvas.selectedIds).toEqual([]);
    mocks.navigate.mock.calls[0][0]();
    expect(ui.drawer.open).toHaveBeenCalledExactlyOnceWith(service.id, tab);
    expect(ui.render().canvas.selectedIds).toEqual([service.id]);
  });

  it("retains the deep-linked service's project after closing and follows later service selection", () => {
    const ui = mount();
    expect(ui.render().projects.selectedProjectId).toBe("project");
    ui.drawer.service = null;
    expect(ui.render().projects.selectedProjectId).toBe("project");
    ui.drawer.service = { ...service, id: "other", projectId: "other-project" };
    expect(ui.render().projects.selectedProjectId).toBe("other-project");
    ui.drawer.service = null;
    expect(ui.render().projects.selectedProjectId).toBe("other-project");
  });

  it("opens Projects and closes the drawer only after guarded navigation proceeds", () => {
    const ui = mount();
    ui.render().openProjects();
    expect(mocks.navigate).toHaveBeenCalledOnce();
    expect(ui.render().projects.open).toBe(false);
    expect(mocks.close).not.toHaveBeenCalled();

    // Keeping edits never calls the queued action; discarding invokes it.
    mocks.navigate.mock.calls[0][0]();
    expect(mocks.close).toHaveBeenCalledOnce();
    ui.drawer.service = null;
    expect(ui.render().projects).toMatchObject({ open: true, selectedProjectId: "project" });
  });

  it("keeps main's tab, session and navigation props on the service drawer", () => {
    const ui = mount();
    expect(ui.render().serviceDrawer).toMatchObject({
      service, tab: "variables", sessionKey: "editor-session",
      onTabChange: ui.drawer.selectTab, onClose: mocks.close,
    });
  });
});

describe("the Refresh button", () => {
  const reload = vi.fn();
  beforeEach(() => vi.stubGlobal("window", { location: { reload } }));
  afterEach(() => {
    vi.unstubAllGlobals();
    setSessionExpired(false);
  });

  it("fetches the current state without reloading the page", async () => {
    mocks.refreshWorkspace.mockResolvedValue(true);
    mount().render().refresh();
    await Promise.resolve();
    expect(mocks.refreshWorkspace).toHaveBeenCalledExactlyOnceWith();
    expect(reload).not.toHaveBeenCalled();
  });

  it("reloads the page if that failed, because the page says why", async () => {
    mocks.refreshWorkspace.mockResolvedValue(false);
    mount().render().refresh();
    await Promise.resolve();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("keeps the page if the session has expired: the notice about it is already there", async () => {
    mocks.refreshWorkspace.mockImplementation(async () => {
      setSessionExpired(true);
      return false;
    });
    mount().render().refresh();
    await Promise.resolve();
    expect(reload).not.toHaveBeenCalled();
  });
});
