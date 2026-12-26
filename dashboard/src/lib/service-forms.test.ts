import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { AppBuildTab, AppDeployTab, AppSettingsTab, DeploymentsTab } from "@/components/service/AppTabs";
import { DeployTriggerSettings } from "@/components/service/DeployTriggerSettings";
import { ImageTagPicker } from "@/components/service/ImageTagPicker";
import { ResourceSettings } from "@/components/service/ResourceSettings";
import { ServiceDrawer } from "@/components/service/ServiceDrawer";
import { ServiceNotes } from "@/components/service/ServiceNotes";
import type { Application, Database } from "./dokploy";
import { serializeServiceDescription } from "./service-notes";

const mocks = vi.hoisted(() => ({
  useState: vi.fn(), useRef: vi.fn(), useEffect: vi.fn(), useDirtyGuard: vi.fn(), started: [] as unknown[],
  updateDatabase: vi.fn(async () => ({ ok: true })),
  saveRole: vi.fn(async (): Promise<{ ok: boolean; error?: string }> => ({ ok: true })),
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
    setAppDockerSourceAction: ok, updateDatabaseAction: mocks.updateDatabase, updateResourcesAction: ok, saveServiceNotesAction: ok,
    saveServiceRoleAction: mocks.saveRole,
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
const dockerfile = { ...app, buildType: "dockerfile", dockerfile: "web.Dockerfile" } as Application;
const db = { kind: "database", id: "db", name: "orders", appName: "orders", engine: "redis", dockerImage: "redis:6", externalPort: null } as unknown as Database;

const drawer = () => mount(ServiceDrawer as Component<Record<string, unknown>>, {
  service: db, services: [db], onSelectService: vi.fn(), tab: "settings", sessionKey: "db", onTabChange: vi.fn(), onClose: vi.fn(),
})();
const builder = (of: Application) => inside(mount(AppBuildTab, { app: of })(), "BuildStrategyForm");
/** These two are shown once their current values have been loaded. */
const commandForm = (name: "StartCommandForm" | "HealthCheckForm") => {
  const editor = inside(mount(name === "HealthCheckForm" ? AppDeployTab : AppBuildTab, { app })(), "AppCommandEditor");
  mocks.useState.mockImplementationOnce(() => [{ command: null, healthCheckSwarm: null }, vi.fn()]).mockImplementationOnce(() => [null, vi.fn()]);
  return inside(elements(editor({ app, healthcheck: name === "HealthCheckForm" })), name);
};

type Field = (tree: Element[]) => { value: unknown; type: (text: string) => void };
const field = (at: number, type = "input"): Field => (tree) => {
  const { value, onChange } = tree.filter((element) => element.type === type)[at].props;
  return { value, type: (text) => (onChange as (event: unknown) => void)({ target: { value: text } }) };
};
const imageField: Field = (tree) => {
  const { image: value, onChange } = tree.find((element) => "currentImage" in element.props)!.props;
  return { value, type: onChange as (image: string) => void };
};

// What is typed, what is stored then, and how the page has it. A phone's keyboard adds a blank after a word.
const forms = [
  ["an app's name", () => AppSettingsTab, app, field(0), "store ", "store", { name: "store" }],
  ["an app's branch", () => inside(mount(DeploymentsTab as Component<Record<string, unknown>>, { app })(), "AutoDeployPanel"), app,
    field(0), "next ", "next", { branch: "next" }],
  ["an app's builder", () => builder(app), app, field(0, "select"), "railpack", "railpack", { buildType: "railpack" }],
  ["an app's Dockerfile", () => builder(dockerfile), dockerfile, field(0), "api/Dockerfile ", "api/Dockerfile", { dockerfile: "api/Dockerfile" }],
  ["the usual Dockerfile", () => builder(dockerfile), dockerfile, field(0), "", "Dockerfile", { dockerfile: "Dockerfile" }],
  ["an app's build context", () => builder(dockerfile), dockerfile, field(1), "api ", "api", { dockerContextPath: "api" }],
  ["an app's build stage", () => builder(dockerfile), dockerfile, field(2), "prod ", "prod", { dockerBuildStage: "prod" }],
  ["an app's image", () => inside(mount(AppBuildTab, { app: image })(), "DockerSourceForm"), image,
    imageField, "nginx:2 ", "nginx:2", { dockerImage: "nginx:2" }],
  ["an app's registry", () => inside(mount(AppBuildTab, { app: image })(), "DockerSourceForm"), image,
    field(0), "ghcr.io ", "ghcr.io", { registryUrl: "ghcr.io" }],
  ["the user at an app's registry", () => inside(mount(AppBuildTab, { app: image })(), "DockerSourceForm"), image,
    field(1), "alice ", "alice", { registryUsername: "alice" }],
  ["an app's start command", () => commandForm("StartCommandForm"), app, field(0), "node a.js ", "node a.js", { command: "node a.js" }],
  ["an app's health check", () => commandForm("HealthCheckForm"), app,
    field(0), "curl -f localhost ", "curl -f localhost", { healthCheckSwarm: { Test: ["CMD-SHELL", "curl -f localhost"] } }],
  ["the time between an app's health checks", () => commandForm("HealthCheckForm"), app,
    field(1), "5.0", "5", { healthCheckSwarm: { Interval: 5_000_000_000 } }],
  ["an app's replicas", () => inside(mount(AppDeployTab, { app })(), "ReplicasForm"), app,
    field(0), "3", "3", { replicas: 3 }],
  ["an app's restart policy", () => inside(mount(AppDeployTab, { app })(), "RestartPolicyForm"), app,
    field(0, "select"), "on-failure", "on-failure", { restartPolicySwarm: { Condition: "on-failure" } }],
  ["an app's limits", () => ResourceSettings, app, field(0), "1.0", "1", { cpuLimit: "1000000000", memoryLimit: null }],
  ["a repository's triggers", () => DeployTriggerSettings, app, field(0, "textarea"), " src/** ", "src/**", { watchPaths: ["src/**"] }],
  ["a database's name", () => inside(drawer(), "SettingsTab"), db, field(0), "cache ", "cache", { name: "cache" }],
  ["a database's version", () => inside(drawer(), "SettingsTab"), db, field(0, "select"), "7", "7", { dockerImage: "redis:7" }],
  ["a database's port", () => inside(drawer(), "SettingsTab"), db, field(1), "6380", "6380", { externalPort: 6380 }],
] as const;

describe("a form of a service", () => {
  beforeEach(() => {
    mocks.useDirtyGuard.mockClear();
    mocks.started.length = 0;
  });
  const props = (service: object, values: object = {}) => {
    const now = { ...service, ...values };
    return { app: now, db: now, service: now, services: [], onClose: vi.fn(), onSelectService: vi.fn(), onSaved: vi.fn() };
  };
  const unsaved = () => mocks.useDirtyGuard.mock.lastCall?.[1];
  const save = (tree: Element[]) => (tree.find((element) => "onSave" in element.props)!.props.onSave as () => void)();

  it.each(forms)("saves %s, and the page may still have the old one for a while", async (_, component, service, input, typed, stored, changed) => {
    const render = mount(component() as Component<Record<string, unknown>>, props(service));
    render();
    expect(unsaved()).toBe(false);
    input(render()).type(typed);
    const tree = render();
    expect(unsaved()).toBe(true);
    expect(tree.find((element) => "onSave" in element.props)!.props.disabled).toBe(false);
    save(tree);
    render();
    expect(unsaved()).toBe(true);
    await Promise.all(mocks.started);
    expect(input(render()).value).toBe(stored);
    expect(unsaved()).toBe(false);
    expect(input(render(props(service, changed))).value).toBe(stored);
    expect(unsaved()).toBe(false);
  });

  it.each(forms)("shows %s as soon as the page has it, for example when its tab is opened again too soon", (_, component, service, input, _typed, stored, changed) => {
    const render = mount(component() as Component<Record<string, unknown>>, props(service));
    const old = input(render()).value;
    expect(old).not.toBe(stored);
    expect(input(render(props(service, changed))).value).toBe(stored);
    expect(unsaved()).toBe(false);
    // Somebody changes it back.
    expect(input(render(props(service))).value).toBe(old);
    expect(unsaved()).toBe(false);
  });

  it("shows no registry any more after its credentials were cleared", async () => {
    const service = { ...image, registryUrl: "ghcr.io", registryUsername: "alice" };
    const render = mount(inside(mount(AppBuildTab, { app: image })(), "DockerSourceForm"), props(service));
    const shown = () => [field(0)(render()).value, field(1)(render()).value];
    expect(shown()).toEqual(["ghcr.io", "alice"]);
    const clear = render().find((element) => element.props.type === "checkbox")!;
    (clear.props.onChange as (event: unknown) => void)({ target: { checked: true } });
    save(render());
    await Promise.all(mocks.started);
    expect(shown()).toEqual(["", ""]);
    expect(unsaved()).toBe(false);
  });

  it("keeps what was typed, whatever arrives, and takes over the rest", async () => {
    const render = mount(inside(drawer(), "SettingsTab"), props(db));
    const [name, port, version] = [field(0), field(1), field(0, "select")];
    name(render()).type("cache");
    const tree = render(props(db, { externalPort: 6380, dockerImage: "redis:7" }));
    expect([name(tree).value, port(tree).value, version(tree).value]).toEqual(["cache", "6380", "7"]);
    expect(unsaved()).toBe(true);
    save(tree);
    expect(mocks.updateDatabase).toHaveBeenLastCalledWith("redis", "db", { name: "cache" });
    port(render(props(db, { externalPort: 6380, dockerImage: "redis:7" }))).type("6381");
    await Promise.all(mocks.started);
    for (const values of [{}, { name: "cache" }]) {
      const now = render(props(db, { externalPort: 6380, dockerImage: "redis:7", ...values }));
      expect([name(now).value, port(now).value]).toEqual(["cache", "6381"]);
      expect(unsaved()).toBe(true);
    }
  });
});

describe("the notes of a service", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("guards a modified notes draft in the drawer's active scope until cancelled", () => {
    vi.stubGlobal("requestAnimationFrame", vi.fn());
    expect(drawer().some((node) => node.props.scope === "db" &&
      elements(node.props.children as ReactNode).some((component) => typeof component.type === "function" && component.type.name === "Header")
    )).toBe(true);
    const render = mount(ServiceNotes, { id: "app", description: "Initial" });
    const edit = render().find((item) => item.props["aria-label"] === "Edit service notes")!;
    (edit.props.onClick as () => void)();
    field(0, "textarea")(render()).type("Edited");
    expect(mocks.useDirtyGuard).toHaveBeenLastCalledWith("Service notes", false);
    const cancel = render().find((item) => item.props.children === "Cancel")!;
    expect(mocks.useDirtyGuard).toHaveBeenLastCalledWith("Service notes", true);
    (cancel.props.onClick as () => void)();
    render();
    expect(mocks.useDirtyGuard).toHaveBeenLastCalledWith("Service notes", false);
  });

  it("labels the role control, hides metadata and saves an override or reset separately from notes", async () => {
    mocks.started.length = 0;
    const notes = "Ask Kim\nOnly on weekdays";
    const description = serializeServiceDescription({ notes, role: "ai" });
    const render = mount(ServiceNotes, { id: "app", description, inferredRole: "worker" });
    const select = () => field(0, "select")(render());
    const control = render().find((item) => item.type === "select")!;
    expect(control.props["aria-label"]).toBe("Service role");
    expect(control.props["aria-describedby"]).toBeTruthy();
    expect(render().filter((item) => item.type === "option").map((item) => item.props.value))
      .toEqual(["auto", "input", "ai", "worker", "database", "dashboard", "trigger"]);
    expect(select().value).toBe("ai");
    select().type("input");
    await Promise.all(mocks.started);
    expect(mocks.saveRole).toHaveBeenLastCalledWith("app", "input");
    expect(select().value).toBe("input");
    select().type("auto");
    await Promise.all(mocks.started);
    expect(mocks.saveRole).toHaveBeenLastCalledWith("app", null);
    expect(select().value).toBe("auto");
    const edit = render().find((item) => item.props["aria-label"] === "Edit service notes")!;
    expect(edit.props.children).toBe(notes);
    (edit.props.onClick as () => void)();
    expect(field(0, "textarea")(render()).value).toBe(notes);
  });

  it("retains the saved role and announces a failure when a role change is rejected", async () => {
    mocks.started.length = 0;
    mocks.saveRole.mockResolvedValueOnce({ ok: false, error: "No access" });
    const render = mount(ServiceNotes, { id: "app", description: null, inferredRole: "ai" });
    field(0, "select")(render()).type("worker");
    await Promise.all(mocks.started);
    expect(field(0, "select")(render()).value).toBe("auto");
    expect(render().find((item) => item.props.role === "alert")?.props.children).toBe("No access");
  });

  it("are shown and edited as they were saved, also while the page still has the old ones", async () => {
    vi.stubGlobal("requestAnimationFrame", vi.fn());
    mocks.started.length = 0;
    let page = { id: "app", description: "Ask Kim" };
    const show = mount(ServiceNotes, page);
    const render = () => show(page);
    const click = (name: string) => (render().find((element) => element.props["aria-label"] === name || element.props.children === name)!.props.onClick as () => void)();
    const shown = () => render().find((element) => element.props["aria-label"] === "Edit service notes")!.props.children;
    click("Edit service notes");
    field(0, "textarea")(render()).type("Ask Kim or Lee ");
    click("Save");
    await Promise.all(mocks.started);
    expect(shown()).toBe("Ask Kim or Lee");
    click("Edit service notes");
    expect(field(0, "textarea")(render()).value).toBe("Ask Kim or Lee");
    click("Cancel");
    page = { id: "app", description: "Ask nobody" };
    render();
    expect(shown()).toBe("Ask nobody");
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
