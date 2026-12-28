import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { AppDeployControls } from "@/agent/components/service/AppDeployControls";
import { AppBuildTab, AppDeployTab, AppSettingsTab, DeploymentsTab, DomainsTab, SchedulesTab } from "@/agent/components/service/AppTabs";
import { BackupsTab } from "@/agent/components/service/BackupsTab";
import { ComposeDomainsTab } from "@/agent/components/service/ComposeTabs";
import { DataTab } from "@/agent/components/service/DataTab";
import { DeployTriggerSettings } from "@/agent/components/service/DeployTriggerSettings";
import { ImageTagPicker } from "@/agent/components/service/ImageTagPicker";
import { AppHttpSettings, NetworkingTab } from "@/agent/components/service/networking";
import { PushProblem } from "@/agent/components/service/PushProblem";
import { ResourceSettings } from "@/agent/components/service/ResourceSettings";
import { ServiceDrawer } from "@/agent/components/service/ServiceDrawer";
import { ServiceNotes } from "@/agent/components/service/ServiceNotes";
import { VariablesTab } from "@/agent/components/service/VariablesTab";
import { VolumesTab } from "@/agent/components/service/VolumesTab";
import type { Application, ComposeService, Database } from "./dokploy";
import { createEditorState } from "./dotenv-editor";

const mocks = vi.hoisted(() => ({
  useState: vi.fn(), useRef: vi.fn(), useEffect: vi.fn(), useDirtyGuard: vi.fn(), started: [] as unknown[], busy: false,
  updateDatabase: vi.fn(async () => ({ ok: true })), pushProblem: vi.fn(async (): Promise<string | null> => null),
}));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState: mocks.useState,
  useRef: mocks.useRef,
  useEffect: mocks.useEffect,
  useCallback: (callback: unknown) => callback,
  useMemo: (make: () => unknown) => make(),
  useReducer: (reduce: (state: unknown, action: unknown) => unknown, first: unknown, make: (first: unknown) => unknown) => {
    const [state, set] = mocks.useState(() => make(first));
    return [state, (action: unknown) => set((now: unknown) => reduce(now, action))];
  },
  useId: () => "service-forms-test",
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));
vi.mock("@/agent/components/use-work", () => ({ useWork: () => [mocks.busy, (work: () => unknown) => mocks.started.push(work())] }));
vi.mock("@/agent/components/DirtyGuard", () => ({
  useDirtyGuard: mocks.useDirtyGuard,
  DirtyGuardScope: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/agent/lib/client-actions", () => {
  const ok = async () => ({ ok: true });
  return {
    updateApplicationAction: ok, updateAppGitBranchAction: ok, saveAppBuildTypeAction: ok,
    setAppDockerSourceAction: ok, updateDatabaseAction: mocks.updateDatabase, updateResourcesAction: ok, saveServiceNotesAction: ok,
    updateDeployTriggersAction: ok, pushProblemAction: async () => ({ ok: true, problem: await mocks.pushProblem() }),
    createDomainAction: ok, createComposeDomainAction: ok, createPortAction: ok, createScheduleAction: ok, createDatabaseBackupAction: ok,
    listDestinationsAction: ok, listDatabaseBackupsAction: ok, listSchedulesAction: ok, domainHttpsConfiguredAction: ok,
  };
});
vi.mock("@/agent/app/db-connect-actions", () => ({}));
vi.mock("@/agent/app/deploy-actions", () => ({ deployOptionsAction: vi.fn() }));
vi.mock("@/agent/app/compose-export-actions", () => ({ loadComposeExportAction: vi.fn() }));
vi.mock("@/agent/components/use-shared-variables", () => ({ useSharedVariableKeys: () => null }));
vi.mock("@/agent/components/use-focus-trap", () => ({ useDialogFocus: () => vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

type Element = ReactElement<Record<string, unknown>>;
type Component<P> = (props: P) => ReactNode;

function elements(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children as ReactNode)];
}

/** Runs a component with state that lasts, so that a form can be edited and saved. */
function mount<P>(component: Component<P>, props: P, states: unknown[] = []) {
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

function named(tree: Element[], name: string): Element {
  const found = tree.find((element) => typeof element.type === "function" && element.type.name === name);
  if (!found) throw new Error(`Missing ${name}`);
  return found;
}

/** A form that isn't exported, from the tab that shows it. */
const inside = (tree: Element[], name: string) => named(tree, name).type as Component<Record<string, unknown>>;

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

/** One of the fields, by what stands in it while it is empty, or by its label. */
const at = (name: string): Field => (tree) => {
  const { value, onChange } = tree.find(({ props }) => props.placeholder === name || props["aria-label"] === name)!.props;
  return { value, type: (text) => (onChange as (event: unknown) => void)({ target: { value: text } }) };
};
const press = (tree: Element[], ...names: string[]) => {
  const button = tree.find(({ props }) => names.includes(props.title as string) || names.includes(props["aria-label"] as string)
    || [props.children].flat().some((child) => typeof child === "string" && names.includes(child.trim())));
  if (!button) throw new Error(`Missing ${names.join(" or ")}`);
  (button.props.onClick as () => void)();
};
/** A part of a tab whose first states are given, as after they were loaded. */
const part = <P,>(tab: Component<P>, props: P, name: string, ...states: unknown[]) => {
  mocks.useState.mockReset().mockImplementation((initial: unknown) => [typeof initial === "function" ? initial() : initial, vi.fn()]);
  for (const state of states) mocks.useState.mockImplementationOnce(() => [state, vi.fn()]);
  return inside(elements(tab(props)), name);
};

const stack = { kind: "compose", id: "stack", name: "blog", appName: "blog", serviceNames: ["web"], domains: [] } as unknown as ComposeService;
const postgres = { ...db, engine: "postgres", databaseName: "orders" } as Database;
const network = { app: { ...app, ports: [], domains: [], redirects: [{ redirectId: "r", regex: "^old$", replacement: "new", permanent: true }], security: [{ securityId: "s", username: "kim" }] } as unknown as Application, services: [], onSelectService: vi.fn() };
const storage = { serviceType: "application", serviceId: "app", mounts: [], pending: false, start: vi.fn(), onDone: vi.fn(), onCancel: vi.fn() };
const schedule = { scheduleId: "one", name: "nightly", cronExpression: "0 3 * * *", command: "node clean.js", shellType: "bash", enabled: true };
const places = { db: postgres, engine: "postgres", destinations: [{ destinationId: "s3", name: "S3", bucket: "b" }], backups: [], onChange: vi.fn(), onDone: vi.fn(), onCancel: vi.fn() };
const backups = (name: string) => part(part(BackupsTab, { db: postgres }, "BackupsPanel") as Component<object>, places, name, places.destinations, [], true, null);
const schedules = (name: string) => part(SchedulesTab, { app }, name, [schedule], null);

// Everything else in a drawer that can be typed into.
const typed = [
  ["a variable that isn't in the list yet", () => VariablesTab, { service: app }, at("New variable value"), [],
    [{ ...createEditorState(null), baseline: "", text: "" }]],
  ["a port", () => part(NetworkingTab, network, "PortsSection"), network, at("8080"), []],
  ["a redirect", () => part(AppHttpSettings, network, "RedirectsSection"), network, at("^https?://example.com/old(.*)"), []],
  ["a changed redirect", () => part(AppHttpSettings, network, "RedirectsSection"), network, at("^https?://example.com/old(.*)"), ["Edit redirect ^old$"]],
  ["a user for an app", () => part(AppHttpSettings, network, "SecuritySection"), network, at("admin"), []],
  ["a user's new password", () => part(AppHttpSettings, network, "SecuritySection"), network, field(1), ["Replace password for kim"]],
  ["a storage", () => part(VolumesTab, { service: app }, "MountForm", [], [], true, null, true), storage, at("/data"), []],
  ["a changed file", () => part(VolumesTab, { service: app }, "MountForm", [], [], true, null, true),
    { ...storage, existing: { mountId: "m", type: "file", mountPath: "/app/.env", content: "A=1" } }, field(0, "textarea"), []],
  ["a schedule", () => schedules("CreateScheduleForm"), { applicationId: "app", onCreated: vi.fn() }, at("node scripts/cleanup.js"), []],
  ["a changed schedule", () => schedules("ScheduleRow"), { schedule, onChanged: vi.fn(), runDisabledReason: null }, field(2), ["Edit"]],
  ["a second place for copies", () => part(backups("DestinationsSection"), places, "DestinationForm", true, null), places, at("my-bucket"), []],
  ["the time for copies", () => part(backups("ScheduleSection"), places, "NewScheduleForm"), places, at("all"), []],
  ["what a deployment is for", () => AppDeployControls, { app }, field(0), [], [null, false, true]],
  ["a query", () => part(DataTab, { service: postgres }, "SqlView", "sql", [{ key: "one" }], "one", null), { app: "orders", targetKey: "one" }, field(0, "textarea"), []],
] as const;

describe("what was typed in a drawer", () => {
  beforeEach(() => {
    mocks.useDirtyGuard.mockClear();
    mocks.started.length = 0;
    mocks.busy = false;
  });
  const unsaved = () => mocks.useDirtyGuard.mock.lastCall?.[1];

  it.each(typed)("isn't lost without a question: %s", (_, component, props, input, first, states: readonly unknown[] = []) => {
    const render = mount(component() as Component<object>, props, [...states]);
    for (const name of first) press(render(), name);
    const empty = input(render()).value as string;
    expect(unsaved()).toBe(false);
    input(render()).type(`${empty}4`);
    render();
    expect(unsaved()).toBe(true);
    input(render()).type(empty);
    render();
    expect(unsaved()).toBe(false);
  });

  // Every one of these forms is empty again after it was sent, for the next entry.
  it.each([
    ["an address of a stack", () => ComposeDomainsTab, { compose: stack }, "app.example.com", { "app.example.com": "one.example.com" }, "Add"],
    ["a port", () => part(NetworkingTab, network, "PortsSection"), network, "8080", { 8080: "81", 80: "80" }, "Add"],
    ["a schedule", () => schedules("CreateScheduleForm"), { applicationId: "app", onCreated: vi.fn() }, "nightly-backup",
      { "nightly-backup": "one", "0 3 * * *": "0 4 * * *", "node scripts/cleanup.js": "true" }, "Create"],
  ] as const)("stays while the one before is being saved: %s", async (_, component, props, name, first, button) => {
    const render = mount(component() as Component<object>, props);
    const send = () => {
      for (const [field, text] of Object.entries(first)) at(field)(render()).type(text);
      const tree = render();
      const add = tree.find(({ props }) => "onClick" in props && ([props.children].flat().includes(button) || props.label === button))!;
      (add.props.onClick as () => void)();
    };
    send();
    await Promise.all(mocks.started);
    for (const field of Object.keys(first)) expect(at(field)(render()).value).toBe("");
    expect(unsaved()).toBe(false);
    send();
    at(name)(render()).type("99");
    await Promise.all(mocks.started);
    expect(at(name)(render()).value).toBe("99");
    render();
    expect(unsaved()).toBe(true);
  });

  it("stays while the one before is being saved: an address", async () => {
    const render = mount(DomainsTab, network);
    const host = () => named(render(), "DomainFields").props as { value: { host: string }; onChange: (typed: object) => void };
    for (const next of ["", "two.example.com"]) {
      host().onChange({ host: "one.example.com" });
      press(render(), "Add");
      if (next) host().onChange({ host: next });
      await Promise.all(mocks.started);
      expect(host().value.host).toBe(next);
    }
    expect(unsaved()).toBe(true);
  });

  it("stays while the one before is being saved: the password of a registry", async () => {
    const render = mount(part(AppBuildTab, { app: image }, "DockerSourceForm"), { app: image });
    for (const next of ["", "two"]) {
      field(2)(render()).type("one");
      (render().find(({ props }) => "onSave" in props)!.props.onSave as () => void)();
      if (next) field(2)(render()).type(next);
      await Promise.all(mocks.started);
      expect(field(2)(render()).value).toBe(next);
    }
  });

  it.each([
    ["an address", () => part(DomainsTab, { app: { ...app, domains: [{ domainId: "one", host: "a.example.com", port: 80 }] } as unknown as Application }, "DomainRow"),
      { d: { domainId: "one", host: "a.example.com", port: 80 }, appId: "app" }, "Edit domain"],
    ["a schedule", () => schedules("ScheduleRow"), { schedule, onChanged: vi.fn(), runDisabledReason: null }, "Edit"],
    ["a second place for copies", () => part(backups("DestinationsSection"), places, "DestinationForm", true, null), places, null],
  ] as const)("can't be typed into a form that closes as soon as it's saved: %s", (_, component, props, open) => {
    const render = mount(component() as Component<object>, props);
    if (open) press(render(), open);
    const fields = (tree: Element[]) => tree.filter(({ type }) => ["input", "select"].includes(type as string) || (typeof type === "function" && type.name === "DomainFields"));
    const form = () => render().find(({ type }) => type === "fieldset")!;
    expect(form().props.disabled).toBe(false);
    expect(fields(elements(form())).length).toBeGreaterThan(0);
    expect(fields(elements(form()))).toHaveLength(fields(render()).length);
    mocks.busy = true;
    expect(form().props.disabled).toBe(true);
  });

  it.each([
    ["RedirectsSection", "^https?://example.com/old(.*)", "Edit redirect ^old$", "^old$"],
    ["SecuritySection", "admin", "Replace password for kim", "kim"],
  ])("isn't replaced by another entry without a question: %s", (name, empty, edit, value) => {
    const sure = vi.fn(() => false);
    vi.stubGlobal("confirm", sure);
    const render = mount(part(AppHttpSettings, network, name), network);
    at(empty)(render()).type("mine");
    press(render(), edit);
    expect(at(empty)(render()).value).toBe("mine");
    sure.mockReturnValue(true);
    press(render(), edit);
    expect(at(empty)(render()).value).toBe(value);
    expect(sure).toHaveBeenCalledTimes(2);
    press(render(), edit);
    expect(sure).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
  });

  it("is still there after a schedule was closed for a moment", () => {
    const render = mount(schedules("ScheduleRow") as Component<object>, { schedule, onChanged: vi.fn(), runDisabledReason: null });
    press(render(), "Edit");
    field(2)(render()).type("node other.js");
    press(render(), "Edit");
    expect(render().filter(({ type }) => type === "input")).toEqual([]);
    expect(unsaved()).toBe(true);
    press(render(), "Edit");
    expect(field(2)(render()).value).toBe("node other.js");
  });

  it("is still there after a look at the tables of a database", () => {
    const render = mount(DataTab, { service: postgres }, ["browse", [{ key: "one", db: "orders" }], "one", null]);
    expect(render().map(({ type }) => typeof type === "function" && type.name)).toEqual(expect.arrayContaining(["BrowseView", "SqlView"]));
  });
});

describe("a list that can't be loaded", () => {
  const shown = (...states: unknown[]) => {
    const tree = mount(SchedulesTab, { app }, states)();
    return [tree.find(({ props }) => props.role === "alert")?.props.children, tree.filter(({ type }) => typeof type === "function" && type.name === "ScheduleRow").length,
      tree.some(({ props }) => [props.children].flat().some((child) => String(child).includes("loading schedules")))];
  };

  it("says so instead of loading forever, and keeps what it knew", () => {
    expect(shown(null, null)).toEqual([undefined, 0, true]);
    expect(shown(null, "Dokploy didn't answer.")).toEqual(["Dokploy didn't answer.", 0, false]);
    expect(shown([schedule], "Dokploy didn't answer.")).toEqual(["Dokploy didn't answer.", 1, false]);
  });
});

describe("putting a copy back", () => {
  it("forgets the chosen file when it comes from another place", () => {
    const props = { ...places, destinations: [...places.destinations, { destinationId: "nas", name: "NAS", bucket: "b" }] };
    const render = mount(backups("RestoreSection") as Component<object>, props,
      ["", "", [{ path: "/orders/monday.sql.gz", isDir: false }], "/orders/monday.sql.gz"]);
    const button = () => render().find(({ props }) => "onClick" in props && [props.children].flat().includes("Restore"))!;
    expect(button().props.disabled).toBe(false);
    field(0, "select")(render()).type("nas");
    expect(field(0, "select")(render()).value).toBe("nas");
    expect(button().props.disabled).toBe(true);
    expect(render().some(({ props }) => props.label === "Backup file (1)")).toBe(false);
  });
});

describe("the notes of a service", () => {
  afterEach(() => vi.unstubAllGlobals());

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

it("says beside the address for pushes what has to be done first, without being asked", async () => {
  const panel = inside(mount(DeploymentsTab as Component<Record<string, unknown>>, { app })(), "AutoDeployPanel");
  const address = inside(mount(panel, { app })(), "WebhookUrl");
  const hint = mount(PushProblem, { then: "Then it works.", otherwise: createElement("em") });
  expect(inside(mount(address, { app: { ...app, hasWebhook: true } })(), "PushProblem")).toBe(PushProblem);
  mocks.useEffect.mockImplementation((run: () => void) => { run(); });
  expect(hint()).toEqual([]);
  await vi.waitFor(() => expect(hint().map(({ type }) => type)).toEqual(["em"]));
  mocks.pushProblem.mockResolvedValue("Dokploy needs an address on the internet first.");
  hint();
  await vi.waitFor(() => expect(hint().map(({ props }) => props.children)).toEqual(["Dokploy needs an address on the internet first. Then it works."]));
  // Without an address there is nothing to say about it.
  expect(mount(address, { app: { ...app, hasWebhook: false } })().map(({ type }) => type)).toEqual(["p"]);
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
