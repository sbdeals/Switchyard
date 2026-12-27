import { afterEach, describe, expect, it, vi } from "vitest";
import { startSchedules } from "./scheduler";

const tasks = vi.hoisted(() => ({
  scopes: vi.fn(), workflows: vi.fn(), backups: vi.fn(), agent: vi.fn(), adapter: {},
}));
vi.mock("server-only", () => ({}));
vi.mock("./state", () => ({ listScopes: tasks.scopes }));
vi.mock("../workflows", () => ({ WORKFLOW_NAMESPACE: "jobs", runDueWorkflows: tasks.workflows }));
vi.mock("../dr-backups", () => ({ RECOVERY_NAMESPACE: "copies", runDueBackups: tasks.backups }));
vi.mock("../dr-backups/adapter", () => ({ backupAdapter: tasks.adapter }));
vi.mock("../agent-runtime/tools/tasks", () => ({ TASK_NAMESPACE: "agent", runDueTasks: tasks.agent }));

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  Reflect.deleteProperty(globalThis, "__switchyardSchedules");
});

describe("server schedules", () => {
  it("starts once, limits concurrency, and continues other accounts while an export is outstanding", async () => {
    vi.useFakeTimers();
    tasks.scopes.mockImplementation(async namespace => namespace === "jobs" ? ["web"]
      : namespace === "agent" ? ["owner"] : ["slow", "shop", "team"]);
    tasks.workflows.mockResolvedValue([]);
    tasks.agent.mockResolvedValue(undefined);
    let finish!: () => void;
    const slow = new Promise<void>(resolve => { finish = resolve; });
    tasks.backups.mockImplementation(async scope => { if (scope === "slow") await slow; });
    startSchedules();
    startSchedules();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(tasks.workflows.mock.calls).toEqual([["web"], ["web"]]);
    expect(tasks.agent.mock.calls).toEqual([["owner"], ["owner"]]);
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
    tasks.agent.mockResolvedValue(undefined);
    tasks.backups.mockRejectedValueOnce(new Error("private exporter")).mockResolvedValue(undefined);
    startSchedules();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(tasks.workflows).toHaveBeenCalledTimes(2);
    expect(tasks.backups).toHaveBeenCalledTimes(4);
    expect(tasks.agent).toHaveBeenCalledTimes(4);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
  });
});
