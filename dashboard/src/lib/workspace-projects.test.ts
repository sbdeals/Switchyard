import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Service } from "./dokploy";
import { setSessionExpired } from "./session-expiry";
import type { Command } from "../components/platform/CommandPalette";
import { PlatformNav } from "../components/platform/PlatformNav";
import { QuickDeployMenu } from "../components/QuickDeployMenu";
import { Workspace } from "../components/Workspace";
import * as aiHooks from "../components/use-ai-nodes";
import { FlowCanvas } from "../components/canvas/FlowCanvas";
import { ProjectsPanel } from "../components/ProjectsPanel";
import { ServiceDrawer } from "../components/service/ServiceDrawer";
import { AgentWorkbench } from "../components/agent-runtime/AgentWorkbench";
import { WireBusInspector } from "../components/wire-bus/WireBusInspector";

const mocks = vi.hoisted(() => ({
  useState: vi.fn(),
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
  useEffect: () => {},
}));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock("@/components/use-service-deeplink", () => ({ useServiceDeeplink: mocks.useServiceDeeplink }));
vi.mock("@/components/platform/Density", () => ({ useDensity: () => ({ mode: "simple" }) }));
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

function mount(services: Service[] = [service]) {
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
        services, projects: [{ projectId: "project", name: "Shop", environments: [] }],
        graph: { edges: [], warnings: {} }, userId: "viewer", notificationScope: "viewer",
      });
      const content = wrapper.props.children;
      tree = content.type(content.props);
    } while (changed);
    const nodes = elements(tree);
    return {
      nodes,
      commands: nodes.find((node) => node.type === PlatformNav)!.props.workspaceCommands as () => Command[],
      deploy: nodes.find((node) => node.type === QuickDeployMenu)?.props,
      canvas: nodes.find((node) => node.type === FlowCanvas)?.props as Parameters<typeof FlowCanvas>[0],
      projects: nodes.find((node) => node.type === ProjectsPanel)?.props,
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

  it("offers Agent on an empty workspace, guards entry and drops it on access loss", () => {
    const ui = mount([]);
    const agent = () => ui.render().control("Agent");
    (agent().onClick as () => void)();
    expect(agent().active).toBe(false);
    mocks.navigate.mock.calls[0][0]();
    expect(agent().active).toBe(true);
    expect(ui.render().deploy).toBeUndefined();
    expect(ui.render().nodes.some(node => node.type === AgentWorkbench)).toBe(false);
    mocks.accessDenied = true;
    expect(agent().active).toBe(false);
    mocks.accessDenied = false;
    expect(agent().active).toBe(false);
    ui.render().commands().find(command => command.id === "agent")!.run();
    mocks.navigate.mock.calls[1][0]();
    expect(agent().active).toBe(true);
  });

  it("keeps project tools in Replay and clears its inputs when a workspace poll denies access", () => {
    const ui = mount();
    (ui.render().control("Replay").onClick as () => void)();
    mocks.navigate.mock.calls[0][0]();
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
  it("reads AI bindings without starting probes for an Overview opened from Grid", ({ onTestFinished }) => {
    const models = vi.spyOn(aiHooks, "useAiNodes");
    onTestFinished(() => models.mockRestore());
    const ui = mount();
    (ui.render().control("Grid").onClick as () => void)();
    mocks.navigate.mock.calls[0][0]();
    ui.drawer.tab = "overview";
    expect(ui.render().serviceDrawer.graph).toBeDefined();
    expect(models).toHaveBeenLastCalledWith(expect.any(Array), null, true, false);
    mocks.accessDenied = true;
    expect(ui.render().serviceDrawer).toMatchObject({ graph: undefined, aiNodes: [], wires: [] });
    expect(models).toHaveBeenLastCalledWith(expect.any(Array), null, false, false);
  });

  it("opens a connected service's Overview only after the drawer's dirty guard accepts the jump", () => {
    const peer = { ...service, id: "worker", name: "Worker" };
    const ui = mount([service, peer]);
    ui.drawer.tab = "overview";
    const drawer = ui.render().serviceDrawer;
    (drawer.onSelectService as (id: string) => void)(peer.id);
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith(expect.any(Function), false);
    expect(ui.drawer.open).not.toHaveBeenCalled();
    mocks.navigate.mock.calls[0][0]();
    expect(ui.drawer.open).toHaveBeenCalledExactlyOnceWith(peer.id, "overview");
  });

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

describe("workspace command bindings", () => {
  it.each(["github", "image", "templates", "compose", "git", "database"])("opens the %s review only after navigation is accepted", id => {
    const ui = mount();
    const find = () => ui.render().commands().find(item => item.id === id)!;
    find().run();
    expect(ui.render().deploy?.menuOpen).toBe(false);
    expect(mocks.close).not.toHaveBeenCalled();
    mocks.navigate.mock.calls[0][0]();
    expect(ui.render().deploy).toMatchObject({ menuOpen: true, command: { id } });
  });

  it("routes Shared Variables to its authorized project", () => {
    const ui = mount();
    ui.render().commands().find(command => command.id === "variables")!.run();
    expect(ui.render().projects?.open).toBe(false);
    mocks.navigate.mock.calls[0][0]();
    expect(ui.render().projects).toMatchObject({
      open: true, initialTarget: { id: "variables", projectId: "project" },
    });
  });

  it("opens the router preview separately from the wire inspector", () => {
    const ui = mount();
    ui.render().commands().find(command => command.id === "router")!.run();
    mocks.navigate.mock.calls[0][0]();
    expect(ui.render().nodes.find(node => node.type === WireBusInspector)?.props.initialPreview).toBe(true);
  });

  it("sends Flowprint to the topology view and consumes its request once", () => {
    const ui = mount();
    ui.render().commands().find(command => command.id === "flowprint")!.run();
    expect(ui.render().canvas.command).toBeUndefined();
    mocks.navigate.mock.calls[0][0]();
    const canvas = ui.render().canvas;
    expect(canvas.command?.id).toBe("flowprint");
    canvas.onCommandHandled?.(canvas.command!.nonce);
    expect(ui.render().canvas.command).toBeUndefined();
  });

  it("uses the guarded drawer and stops offering service detail after access is revoked", () => {
    const ui = mount();
    const find = () => ui.render().commands().find(item => item.id === "service:app:build");
    find()!.run();
    expect(ui.drawer.open).not.toHaveBeenCalled();
    mocks.navigate.mock.calls[0][0]();
    expect(ui.drawer.open).toHaveBeenCalledExactlyOnceWith("app", "build");
    mocks.accessDenied = true;
    expect(find()).toBeUndefined();
    expect(ui.render().commands().filter(command => !command.disabledReason).map(item => item.id)).toEqual(["refresh"]);
  });
});
