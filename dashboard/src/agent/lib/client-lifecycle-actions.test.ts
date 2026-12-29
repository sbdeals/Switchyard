import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as client from "./client-actions";
import { logoutAction as serverLogout } from "@/app/login/actions";
import { OTHER_PAGE_MESSAGE, SESSION_EXPIRED_MESSAGE } from "./action-call";
import { dismissSessionExpiry, isSessionExpired, setSessionExpired } from "./session-expiry";
import { subscribeServiceLifecycle, type ServiceLifecycleEvent } from "./service-lifecycle";
import { noting } from "./unheard";
import { offerWorkspaceRefresh } from "./workspace-refresh";

const server = vi.hoisted(() => new Proxy({} as Record<string, ReturnType<typeof vi.fn>>, {
  has: (_target, key) => typeof key === "string" && key.endsWith("Action"),
  get: (target, key) => {
    if (typeof key !== "string" || !key.endsWith("Action")) return undefined;
    return (target[key] ??= vi.fn());
  },
}));
vi.mock("@/agent/app/actions", () => server);
vi.mock("@/agent/app/deploy-actions", () => server);
vi.mock("@/agent/app/loss-actions", () => server);
vi.mock("@/agent/app/auto-domain-actions", () => server);
vi.mock("@/agent/app/port-diagnosis-actions", () => server);
vi.mock("@/agent/app/db-connect-actions", () => server);
vi.mock("@/agent/app/compose-export-actions", () => server);
vi.mock("@/agent/app/deploy-trigger-actions", () => server);
vi.mock("@/agent/app/environment-compare-actions", () => server);
vi.mock("@/agent/app/environment-duplicate-actions", () => server);
vi.mock("@/agent/app/shared-variable-actions", () => server);
vi.mock("@/app/login/actions", () => ({ logoutAction: vi.fn() }));

const ONLY_READ = [
  "compareEnvironmentsAction", "domainHttpsConfiguredAction", "getAutoDomainStatusAction", "getDatabaseConnectionAction",
  "getProjectSettingsAction", "getSharedVariableKeysAction", "getSharedVariablesAction", "githubBranchesAction", "githubConnectionsAction",
  "githubRepositoriesAction", "isDatabaseInsideAction", "listBackupFilesAction", "listDatabaseBackupsAction", "listDestinationsAction",
  "listMountsAction", "listScheduleExecutionsAction", "listSchedulesAction", "listTemplatesAction", "loadComposeExportAction",
  "loadComposeFileAction", "loadServiceCommandsAction", "loadServiceEnvAction", "loadServiceWebhookAction",
  "preflightDuplicateEnvironmentAction", "previewDeployTriggersAction", "pushProblemAction", "revealEnvironmentVariableAction",
  "testDestinationAction", "whatGetsLostAction",
];

let events: ServiceLifecycleEvent[];
let unsubscribe: () => void;
const page = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
beforeEach(() => {
  vi.stubGlobal("window", page);
  for (const action of Object.values(server)) action.mockReset().mockResolvedValue({ ok: true });
  server.whatGetsLostAction.mockResolvedValue({ ok: true, loses: {} });
  setSessionExpired(false);
  events = [];
  unsubscribe = subscribeServiceLifecycle((event) => events.push(event));
});
afterEach(() => unsubscribe());

describe("client lifecycle action coverage", () => {
  it.each([
    { action: "deploy", run: () => client.appLifecycleAction("service", "deploy") },
    { action: "stop", run: () => client.lifecycleAction("postgres", "service", "stop") },
    { action: "start", run: () => client.composeLifecycleAction("service", "start") },
    { action: "delete", run: () => client.appLifecycleAction("service", "remove") },
    { action: "delete", run: () => client.lifecycleAction("postgres", "service", "remove") },
    { action: "delete", run: () => client.composeLifecycleAction("service", "remove") },
    { action: "rollback", run: () => client.rollbackDeploymentAction("rollback", "service") },
    { action: "deploy", run: () => client.deployOptionsAction("service", { kind: "deploy" }) },
    { action: "redeploy", run: () => client.deployOptionsAction("service", { kind: "redeploy" }) },
    { action: "redeploy", run: () => client.deployOptionsAction("service", { kind: "message", title: "Release", description: "" }) },
    { action: "redeploy", run: () => client.updateApplicationAction("service", {}, true) },
    { action: "redeploy", run: () => client.saveAppBuildTypeAction("service", { buildType: "nixpacks" }, true) },
    { action: "redeploy", run: () => client.setAppDockerSourceAction("service", "image", undefined, true) },
    { action: "redeploy", run: () => client.saveComposeFileAction("service", "services: {}", true) },
    { action: "restart", run: () => client.restartServiceAction("postgres", "service") },
    { action: "restart", run: () => client.updateDatabaseAction("postgres", "service", { externalPort: 5432 }) },
  ])("tracks $action through its guarded client request", async ({ action, run }) => {
    await expect(run()).resolves.toEqual({ ok: true });
    expect(events).toEqual([
      { serviceId: "service", action, phase: "start", requestId: expect.any(Number) },
      { serviceId: "service", action, phase: "success", requestId: events[0].requestId },
    ]);
  });

  it("does not show deployment progress for settings-only changes", async () => {
    await client.deployOptionsAction("service", { kind: "clean-cache", enabled: true });
    await client.updateApplicationAction("service", { name: "Name" });
    await client.saveAppBuildTypeAction("service", { buildType: "nixpacks" });
    await client.setAppDockerSourceAction("service", "image");
    await client.saveComposeFileAction("service", "services: {}");
    await client.updateDatabaseAction("postgres", "service", { name: "Name" });
    expect(events).toEqual([]);
  });

  it("preserves session recovery and reports the failure before a successful retry", async () => {
    server.appLifecycleAction.mockRejectedValueOnce(new Error(SESSION_EXPIRED_MESSAGE));
    await expect(client.appLifecycleAction("service", "stop")).resolves.toMatchObject({ ok: false, code: "unauthenticated" });
    expect(isSessionExpired()).toBe(true);
    expect(events.map((event) => event.phase)).toEqual(["start", "error"]);

    await client.appLifecycleAction("service", "stop");
    expect(isSessionExpired()).toBe(false);
    expect(events.map((event) => event.phase)).toEqual(["start", "error", "start", "success"]);
  });

  it("brings a dismissed session notice back when the next action fails", async () => {
    server.appLifecycleAction.mockRejectedValue(new Error(SESSION_EXPIRED_MESSAGE));
    await client.appLifecycleAction("service", "stop");
    dismissSessionExpiry();
    expect(isSessionExpired()).toBe(false);
    await client.appLifecycleAction("service", "stop");
    expect(isSessionExpired()).toBe(true);
  });
});

describe("an app that would lose what it has saved", () => {
  const words = "What Shop has saved in /srv gets lost, and nobody can bring it back.";
  const asked = vi.fn();
  beforeEach(() => {
    vi.stubGlobal("confirm", asked.mockReset().mockReturnValue(false));
    server.whatGetsLostAction.mockResolvedValue({ ok: true, loses: { service: words } });
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    { change: "stop", name: "appLifecycleAction", run: () => client.appLifecycleAction("service", "stop") },
    { change: "stop", name: "restartServiceAction", run: () => client.restartServiceAction("application", "service") },
    { change: "stop", name: "updateDatabaseAction", run: () => client.updateDatabaseAction("postgres", "service", { externalPort: 5432 }) },
    { change: "deploy", name: "lifecycleAction", run: () => client.lifecycleAction("postgres", "service", "deploy") },
    { change: "deploy", name: "composeLifecycleAction", run: () => client.composeLifecycleAction("service", "deploy") },
    { change: "deploy", name: "deployOptionsAction", run: () => client.deployOptionsAction("service", { kind: "redeploy" }) },
    { change: "deploy", name: "updateApplicationAction", run: () => client.updateApplicationAction("service", {}, true) },
    { change: "deploy", name: "saveComposeFileAction", run: () => client.saveComposeFileAction("service", "services: {}", true) },
  ])("isn't touched by $name before its owner has read that", async ({ change, name, run }) => {
    // Not an error: they only don't want it.
    expect(await run()).toEqual({ ok: false, error: "" });
    expect(server.whatGetsLostAction).toHaveBeenCalledWith(["service"], change);
    expect(asked).toHaveBeenCalledWith(words);
    expect(server[name]).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    asked.mockReturnValue(true);
    expect(await run()).toEqual({ ok: true });
    expect(server[name]).toHaveBeenCalledTimes(1);
  });

  it("goes back only after one question that says both", async () => {
    await client.rollbackDeploymentAction("rollback", "service", "Roll back?");
    expect(asked).toHaveBeenCalledWith(`Roll back?\n\n${words}`);
    server.whatGetsLostAction.mockResolvedValue({ ok: true, loses: {} });
    await client.rollbackDeploymentAction("rollback", "service", "Roll back?");
    expect(asked).toHaveBeenLastCalledWith("Roll back?");
    expect(server.rollbackDeploymentAction).not.toHaveBeenCalled();
  });

  it("isn't asked about twice, or where nothing can get lost", async () => {
    await client.appLifecycleAction.told("service", "stop");
    await client.appLifecycleAction("service", "start");
    await client.appLifecycleAction("service", "remove");
    await client.updateApplicationAction("service", {});
    expect(server.whatGetsLostAction).not.toHaveBeenCalled();
    server.whatGetsLostAction.mockResolvedValue({ ok: true, loses: {} });
    await client.appLifecycleAction("service", "stop");
    expect(asked).not.toHaveBeenCalled();
    expect(server.appLifecycleAction).toHaveBeenCalledTimes(4);
  });

  it("stays as it is when nobody could look", async () => {
    server.whatGetsLostAction.mockResolvedValue({ ok: false, error: "Nothing was changed." });
    expect(await client.appLifecycleAction("service", "stop")).toEqual({ ok: false, error: "Nothing was changed." });
    expect(server.appLifecycleAction).not.toHaveBeenCalled();
  });
});

describe("the current state after an action", () => {
  const refresh = vi.fn(async () => true);
  let takeBack: () => void;
  beforeEach(() => {
    refresh.mockReset().mockResolvedValue(true);
    takeBack = offerWorkspaceRefresh(refresh);
    vi.stubGlobal("confirm", () => true);
  });
  afterEach(() => { takeBack(); vi.unstubAllGlobals(); });

  it("is fetched after every change, but not after reading", async () => {
    const reads: string[] = [];
    for (const [name, run] of Object.entries(client)) {
      if (!name.endsWith("Action") || name === "logoutAction") continue;
      refresh.mockClear();
      await (run as (...args: unknown[]) => Promise<unknown>)("one", "two", {}, {});
      if (refresh.mock.calls.length === 0) reads.push(name);
    }
    expect(reads.sort()).toEqual(ONLY_READ);
  });

  it("has arrived when an action is done whose result the page shows straight from it", async () => {
    let arrive!: () => void;
    refresh.mockImplementation(() => new Promise((resolve) => { arrive = () => resolve(true); }));
    const waiting: string[] = [];
    for (const [name, run] of Object.entries(client)) {
      if (!name.endsWith("Action") || name === "logoutAction") continue;
      let done = false;
      void (run as (...args: unknown[]) => Promise<unknown>)("one", "two", {}, {}).then(() => { done = true; });
      await new Promise((resolve) => setTimeout(resolve));
      if (!done) waiting.push(name);
      arrive?.();
      await new Promise((resolve) => setTimeout(resolve));
      expect(done, name).toBe(true);
    }
    expect(waiting.sort()).toEqual([
      "createComposeDomainAction", "createDomainAction", "createEnvironmentAction", "createPortAction",
      "createProjectAction", "createRedirectAction", "createSecurityAction", "deleteDomainAction", "deletePortAction",
      "deleteRedirectAction", "deleteSecurityAction", "generateComposeDomainAction", "generateDomainAction",
      "removeEnvironmentAction", "removeProjectAction", "updateDomainAction",
      "updateRedirectAction", "updateSecurityAction",
    ]);
  });

  it("has arrived when the menu shows whether builds skip their cache", async () => {
    refresh.mockReturnValue(new Promise(() => {}));
    const settled = vi.fn();
    void client.deployOptionsAction("app", { kind: "clean-cache", enabled: true }).then(settled);
    void client.deployOptionsAction("app", { kind: "deploy" }).then(settled);
    await new Promise((resolve) => setTimeout(resolve));
    expect(settled).toHaveBeenCalledTimes(1);
  });

  it("is also fetched after a failure, which may have changed something", async () => {
    server.createDomainAction.mockResolvedValueOnce({ ok: false, error: "No" });
    refresh.mockReturnValueOnce(new Promise(() => {})); // An error is shown at once.
    await client.createDomainAction("app", { host: "shop.example.com" } as never);
    expect(refresh).toHaveBeenCalledTimes(1);
    server.createDomainAction.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    // Whether it reached the server, nobody knows.
    expect(await client.createDomainAction("app", { host: "shop.example.com" } as never)).toEqual({ ok: false, error: expect.stringContaining("Look whether it was done") });
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});

describe("a storage with which an app would lose something", () => {
  const input = { serviceType: "application", serviceId: "app", type: "volume", mountPath: "/srv", volumeName: "photos" } as const;
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [true, [[input], [input, true]], { ok: true }],
    [false, [[input]], { ok: false, error: "" }],
  ])("is added only once its owner has read that (agreed: %s)", async (agreed, calls, result) => {
    const confirm = vi.fn(() => agreed);
    vi.stubGlobal("confirm", confirm);
    server.createMountAction.mockResolvedValueOnce({ ok: false, error: "", asks: "What Shop has saved in /srv gets lost." });
    expect(await client.createMountAction(input)).toMatchObject(result);
    expect(confirm).toHaveBeenCalledExactlyOnceWith("What Shop has saved in /srv gets lost.");
    expect(server.createMountAction.mock.calls).toEqual(calls);
  });
});

describe("a page that is closed while something waits for its turn", () => {
  /** Whether the browser asks before it closes the page. */
  const asks = () => {
    const added = page.addEventListener.mock.lastCall;
    if (!added || page.removeEventListener.mock.invocationCallOrder.at(-1)! > page.addEventListener.mock.invocationCallOrder.at(-1)!) return false;
    expect(added[0]).toBe("beforeunload");
    const event = { preventDefault: vi.fn() };
    added[1](event);
    return event.preventDefault.mock.calls.length > 0;
  };
  beforeEach(() => { page.addEventListener.mockClear(); page.removeEventListener.mockClear(); });

  it("asks first, because Next sends one change after the other", async () => {
    const answers: (() => void)[] = [];
    server.lifecycleAction.mockImplementation(() => new Promise((resolve) => { answers.push(() => resolve({ ok: true })); }));
    expect(asks()).toBe(false);
    const first = client.lifecycleAction("postgres", "one", "start");
    // The server has this one, and finishes it.
    expect(asks()).toBe(false);
    void client.listSchedulesAction("one" as never);
    expect(asks()).toBe(false);
    const second = client.lifecycleAction("postgres", "two", "stop");
    expect(asks()).toBe(true);
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[0]();
    await first;
    expect(asks()).toBe(false);
    answers[1]();
    await second;
    expect(page.removeEventListener).toHaveBeenCalledExactlyOnceWith(...page.addEventListener.mock.calls[0]);
  });
});

describe("a form that was closed before its work was over", () => {
  it("has the failure of each change noted, also of one that asks something first, but not of what is only read", async () => {
    vi.stubGlobal("confirm", () => true);
    const quiet: string[] = [];
    for (const action of Object.values(server)) action.mockResolvedValue({ ok: false, error: "No" });
    server.whatGetsLostAction.mockResolvedValue({ ok: true, loses: { one: "Its photos get lost." } });
    for (const [name, run] of Object.entries(client)) {
      if (!name.endsWith("Action") || name === "logoutAction") continue;
      const { failure } = await noting(async () => { await (run as (...args: unknown[]) => Promise<unknown>)("one", "two", {}, {}); });
      if (!failure) quiet.push(name);
    }
    expect(quiet.sort()).toEqual(ONLY_READ);
    vi.unstubAllGlobals();
  });
});

describe("signing out", () => {
  const replace = vi.fn();
  beforeEach(() => {
    replace.mockReset();
    vi.stubGlobal("window", { location: { replace } });
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["it worked", undefined],
    ["the session has expired", new Error(SESSION_EXPIRED_MESSAGE)],
    ["the network has failed", new TypeError("Failed to fetch")],
  ])("leaves the workspace if %s", async (_result, error) => {
    if (error) vi.mocked(serverLogout).mockRejectedValueOnce(error);
    await client.logoutAction();
    expect(replace).toHaveBeenCalledExactlyOnceWith("/login");
  });

  it("shows why if the dashboard refused it, because the session is still there", async () => {
    vi.mocked(serverLogout).mockRejectedValueOnce(new Error(OTHER_PAGE_MESSAGE));
    await expect(client.logoutAction()).rejects.toThrow(OTHER_PAGE_MESSAGE);
    expect(replace).not.toHaveBeenCalled();
  });
});
