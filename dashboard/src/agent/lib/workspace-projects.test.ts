import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Service } from "./dokploy";
import { setSessionExpired } from "./session-expiry";
import { Workspace } from "../components/Workspace";
import { ProjectsPanel } from "../components/ProjectsPanel";
import { ServiceDrawer } from "../components/service/ServiceDrawer";
import { FlowCanvas } from "../components/canvas/FlowCanvas";
import { GettingStarted } from "../components/GettingStarted";
import { QuickDeployMenu } from "../components/QuickDeployMenu";

const mocks = vi.hoisted(() => ({
  useState: vi.fn(),
  useServiceDeeplink: vi.fn(),
  navigate: vi.fn(),
  close: vi.fn(),
  refreshWorkspace: vi.fn(),
}));
vi.mock("@/agent/lib/workspace-refresh", () => ({ refreshWorkspace: mocks.refreshWorkspace }));
vi.mock("server-only", () => ({}));
vi.mock("@/agent/lib/docker", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/agent/lib/docker")>()), listVolumeDiskUsage: vi.fn(async () => null) }));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState: mocks.useState,
  useMemo: <T,>(factory: () => T) => factory(),
  useCallback: <T,>(callback: T) => callback,
  useRef: <T,>(value: T) => ({ current: value }),
  useEffect: () => {},
  useSyncExternalStore: <T,>(_subscribe: unknown, _onThisScreen: unknown, onTheServer: () => T) => onTheServer(),
}));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock("@/agent/components/use-service-deeplink", () => ({ useServiceDeeplink: mocks.useServiceDeeplink }));
vi.mock("@/agent/components/DirtyGuard", () => ({
  DirtyGuardProvider: () => null,
  useGuardedNavigation: () => ({ navigate: mocks.navigate }),
}));
vi.mock("@/agent/components/ServiceCard", () => ({ ServiceCard: () => null }));
vi.mock("@/agent/components/QuickDeployMenu", () => ({ QuickDeployMenu: () => null }));
vi.mock("@/agent/components/ProjectsPanel", () => ({ ProjectsPanel: () => null }));
vi.mock("@/agent/components/canvas/FlowCanvas", () => ({ FlowCanvas: () => null }));
vi.mock("@/agent/components/service/ServiceDrawer", () => ({ ServiceDrawer: () => null }));
vi.mock("@/agent/components/use-workspace-polling", () => ({ useWorkspacePolling: (initial: unknown) => initial }));
vi.mock("@/agent/components/DeployNotifications", () => ({ DeployNotifications: () => null }));
vi.mock("@/agent/components/ActivityPanel", () => ({ ActivityPanel: () => null }));
vi.mock("@/agent/components/KeyboardShortcuts", () => ({ KeyboardShortcuts: () => null }));
vi.mock("@/agent/components/ProjectLogs", () => ({ ProjectLogs: () => null }));
vi.mock("@/agent/components/BulkActionDialog", () => ({ BulkActionDialog: () => null }));

type Element = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
function elements(node: ReactNode): Element[] {
  return Children.toArray(node).flatMap((child) => {
    if (!isValidElement(child)) return [];
    const element = child as Element;
    return [element, ...elements(element.props.children)];
  });
}
const service = { id: "app", name: "app", appName: "app", status: "running", projectId: "project", kind: "application" } as Service;

function mount(services = [service], guest = false) {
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
      const wrapper = Workspace({ services: [...services], projects: [], graph: { edges: [], warnings: [] }, guest });
      const content = wrapper.props.children;
      tree = content.type(content.props);
    } while (changed);
    const nodes = elements(tree);
    return {
      projects: nodes.find((node) => node.type === ProjectsPanel)!.props,
      welcome: nodes.find((node) => typeof node.props.onMaking === "function")?.props,
      canvas: nodes.some((node) => node.type === FlowCanvas),
      offers: nodes.filter((node) => node.type === QuickDeployMenu || node.type === GettingStarted).length,
      serviceDrawer: nodes.find((node) => node.type === ServiceDrawer)!.props,
      openProjects: nodes.find((node) => node.type === "button" &&
        Children.toArray(node.props.children).includes(" Projects"))!.props.onClick as () => void,
      refresh: nodes.find((node) => node.type === "button" &&
        elements(node.props.children).some((child) => child.props.children === "Refresh"))!.props.onClick as () => void,
    };
  }
  return { drawer, render, services };
}

beforeEach(() => vi.resetAllMocks());

describe("project settings in the deep-linked workspace", () => {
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

describe("the first service", () => {
  it("leaves the window in which it is made open until that is done with it", () => {
    const ui = mount([]);
    const making = ui.render().welcome!.onMaking as (making: boolean) => void;
    making(true);
    ui.services.push(service);
    expect(ui.render()).toMatchObject({ canvas: false, welcome: {} });
    making(false);
    expect(ui.render()).toMatchObject({ canvas: true, welcome: undefined });
  });
});

describe("somebody who may not make apps", () => {
  it("isn't offered to make any, and sees those that are shown to them", () => {
    expect(mount([]).render().offers).toBe(2);
    expect(mount([], true).render()).toMatchObject({ offers: 0, canvas: false, welcome: undefined });
    expect(mount([service], true).render()).toMatchObject({ offers: 0, canvas: true });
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
