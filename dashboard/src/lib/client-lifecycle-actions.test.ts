import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as client from "./client-actions";
import { logoutAction as serverLogout } from "@/app/login/actions";
import { OTHER_PAGE_MESSAGE, SESSION_EXPIRED_MESSAGE } from "./action-call";
import { dismissSessionExpiry, isSessionExpired, setSessionExpired } from "./session-expiry";
import { subscribeServiceLifecycle, type ServiceLifecycleEvent } from "./service-lifecycle";
import { offerWorkspaceRefresh } from "./workspace-refresh";

const server = vi.hoisted(() => new Proxy({} as Record<string, ReturnType<typeof vi.fn>>, {
  has: (_target, key) => typeof key === "string" && key.endsWith("Action"),
  get: (target, key) => {
    if (typeof key !== "string" || !key.endsWith("Action")) return undefined;
    return (target[key] ??= vi.fn());
  },
}));
vi.mock("@/app/actions", () => server);
vi.mock("@/app/deploy-actions", () => ({ deployOptionsAction: server.deployOptionsAction }));
vi.mock("@/app/auto-domain-actions", () => ({ getAutoDomainStatusAction: vi.fn(), repairAutoDomainsAction: vi.fn() }));
vi.mock("@/app/port-diagnosis-actions", () => ({ applyDetectedApplicationPortAction: vi.fn() }));
vi.mock("@/app/db-connect-actions", () => ({ getDatabaseConnectionAction: vi.fn() }));
vi.mock("@/app/login/actions", () => ({ logoutAction: vi.fn() }));

let events: ServiceLifecycleEvent[];
let unsubscribe: () => void;
beforeEach(() => {
  for (const action of Object.values(server)) action.mockReset().mockResolvedValue({ ok: true });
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

describe("the current state after an action", () => {
  const refresh = vi.fn(async () => true);
  let takeBack: () => void;
  beforeEach(() => {
    refresh.mockReset().mockResolvedValue(true);
    takeBack = offerWorkspaceRefresh(refresh);
  });
  afterEach(() => takeBack());

  it("is fetched after every change, but not after reading", async () => {
    const reads: string[] = [];
    for (const [name, run] of Object.entries(client)) {
      if (!name.endsWith("Action") || name === "logoutAction") continue;
      refresh.mockClear();
      await (run as (...args: unknown[]) => Promise<unknown>)("one", "two", {}, {});
      if (refresh.mock.calls.length === 0) reads.push(name);
    }
    expect(reads.sort()).toEqual([
      "getAutoDomainStatusAction", "getDatabaseConnectionAction", "githubBranchesAction", "githubConnectionsAction",
      "githubRepositoriesAction", "listBackupFilesAction", "listDatabaseBackupsAction", "listDestinationsAction",
      "listMountsAction", "listScheduleExecutionsAction", "listSchedulesAction", "listTemplatesAction",
      "loadComposeFileAction", "loadServiceCommandsAction", "loadServiceEnvAction", "loadServiceWebhookAction",
      "testDestinationAction",
    ]);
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
    await expect(client.createDomainAction("app", { host: "shop.example.com" } as never)).rejects.toThrow("Failed to fetch");
    expect(refresh).toHaveBeenCalledTimes(2);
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
