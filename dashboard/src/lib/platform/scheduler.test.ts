import { afterEach, describe, expect, it, vi } from "vitest";
import { startSchedules } from "./scheduler";

const tasks = vi.hoisted(() => ({
  scopes: vi.fn(), workflows: vi.fn(), backups: vi.fn(), health: vi.fn(), deployments: vi.fn(), adapter: {},
}));
vi.mock("server-only", () => ({}));
vi.mock("./state", () => ({ listScopes: tasks.scopes }));
vi.mock("../workflows", () => ({ WORKFLOW_NAMESPACE: "jobs", runDueWorkflows: tasks.workflows }));
vi.mock("../dr-backups", () => ({ RECOVERY_NAMESPACE: "copies", runDueBackups: tasks.backups }));
vi.mock("../dr-backups/adapter", () => ({ backupAdapter: tasks.adapter }));
vi.mock("../health-checks-server", () => ({ HEALTH_CHECK_NAMESPACE: "health", runDueHealthChecks: tasks.health }));
vi.mock("../deployment-webhooks", () => ({ scanDeploymentWebhooks: async () => tasks.deployments() }));

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  Reflect.deleteProperty(globalThis, "__switchyardSchedules");
});

describe("server schedules", () => {
  it("runs health policies independently of an outstanding deployment scan", async () => {
    vi.useFakeTimers();
    tasks.scopes.mockImplementation(async namespace => namespace === "health" ? ["api"] : []);
    tasks.health.mockResolvedValue(undefined);
    let finish!: () => void;
    tasks.deployments.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    startSchedules();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(tasks.health.mock.calls).toEqual([["api"], ["api"]]);
    expect(tasks.deployments).toHaveBeenCalledOnce();
    finish();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(tasks.deployments).toHaveBeenCalledTimes(2);
  });

  it("starts once, limits concurrency, and continues other accounts while an export is outstanding", async () => {
    vi.useFakeTimers();
    tasks.scopes.mockImplementation(async namespace => namespace === "jobs" ? ["web"] : ["slow", "shop", "team"]);
    tasks.workflows.mockResolvedValue([]);
    tasks.health.mockResolvedValue(undefined);
    let finish!: () => void;
    const slow = new Promise<void>(resolve => { finish = resolve; });
    tasks.backups.mockImplementation(async scope => { if (scope === "slow") await slow; });
    startSchedules();
    startSchedules();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(tasks.workflows.mock.calls).toEqual([["web"], ["web"]]);
    expect(tasks.backups.mock.calls).toEqual(["slow", "shop", "team", "shop", "team"].map(id => [id, tasks.adapter]));
    finish();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(tasks.backups).toHaveBeenCalledTimes(8);
  });

  it("recovers from store and account errors with no sensitive logs", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    tasks.scopes.mockRejectedValueOnce(new Error("private connection")).mockResolvedValue(["one", "two"]);
    tasks.workflows.mockResolvedValue([]);
    tasks.health.mockResolvedValue(undefined);
    tasks.backups.mockRejectedValueOnce(new Error("private exporter")).mockResolvedValue(undefined);
    startSchedules();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(tasks.workflows).toHaveBeenCalledTimes(2);
    expect(tasks.backups).toHaveBeenCalledTimes(4);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
  });
});
