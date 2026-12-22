import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as client from "./client-actions";
import { logoutAction as serverLogout } from "@/app/login/actions";
import { OTHER_PAGE_MESSAGE, SESSION_EXPIRED_MESSAGE } from "./action-call";
import { dismissSessionExpiry, isSessionExpired, setSessionExpired } from "./session-expiry";
import { subscribeServiceLifecycle, type ServiceLifecycleEvent } from "./service-lifecycle";
import { runServiceAction } from "./bulk-actions";
import type { Application } from "./dokploy";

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
    { action: "restart", run: () => client.updateDatabaseAction("postgres", "service", "service", { externalPort: 5432 }) },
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
    await client.updateDatabaseAction("postgres", "service", "service", { name: "Name" });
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

  it("tracks both operations of a bulk restart", async () => {
    const service = { kind: "application", id: "service" } as Application;
    await runServiceAction(service, "restart", {
      application: client.appLifecycleAction,
      compose: client.composeLifecycleAction,
      database: client.lifecycleAction,
    });
    expect(events.map(({ action, phase }) => ({ action, phase }))).toEqual([
      { action: "stop", phase: "start" },
      { action: "stop", phase: "success" },
      { action: "start", phase: "start" },
      { action: "start", phase: "success" },
    ]);
  });
});

describe("signing out", () => {
  const assign = vi.fn();
  beforeEach(() => {
    assign.mockReset();
    vi.stubGlobal("window", { location: { assign } });
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["it worked", undefined],
    ["the session has expired", new Error(SESSION_EXPIRED_MESSAGE)],
    ["the network has failed", new TypeError("Failed to fetch")],
  ])("leaves the workspace if %s", async (_result, error) => {
    if (error) vi.mocked(serverLogout).mockRejectedValueOnce(error);
    await client.logoutAction();
    expect(assign).toHaveBeenCalledExactlyOnceWith("/login");
  });

  it("shows why if the dashboard refused it, because the session is still there", async () => {
    vi.mocked(serverLogout).mockRejectedValueOnce(new Error(OTHER_PAGE_MESSAGE));
    await expect(client.logoutAction()).rejects.toThrow(OTHER_PAGE_MESSAGE);
    expect(assign).not.toHaveBeenCalled();
  });
});
