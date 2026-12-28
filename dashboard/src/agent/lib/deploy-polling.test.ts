import { describe, expect, it } from "vitest";
import { pollingInterval, serviceNeedsFastRefresh } from "./deploy-polling";
const idle = { projectId: "one", status: "done", deployments: [{ status: "done", createdAt: "2026-01-02" }] };
const active = { projectId: "two", status: "running", deployments: [{ status: "running", createdAt: "2026-01-02" }] };
const defaults = { hidden: false, services: [idle], projectId: null, failures: 0 };

describe("workspace polling cadence", () => {
  it("pauses hidden tabs even during actions and errors", () => {
    expect(pollingInterval({ ...defaults, hidden: true, services: [active], failures: 2 })).toBeNull();
  });
  it("refreshes settled and empty workspaces every 20 seconds", () => {
    expect(pollingInterval(defaults)).toBe(20_000);
    expect(pollingInterval({ ...defaults, services: [] })).toBe(20_000);
  });
  it.each(["running", "queued"])("starts fast for latest %s deployments", (status) => {
    expect(pollingInterval({ ...defaults, services: [{ ...active, deployments: [{ status }] }] })).toBe(2500);
  });
  it("includes coarse status before a deployment row appears and lifecycle actions", () => {
    expect(serviceNeedsFastRefresh({ projectId: "one", status: "running" })).toBe(true);
    expect(serviceNeedsFastRefresh({ ...idle, pendingAction: "stop" })).toBe(true);
  });
  it("ignores stale running rows and coarse status after the latest deployment finishes", () => {
    expect(serviceNeedsFastRefresh({ ...active, deployments: [
      { status: "running", createdAt: "2026-01-01" }, ...idle.deployments,
    ] })).toBe(false);
  });
  it("accelerates only the selected project's services", () => {
    expect(pollingInterval({ ...defaults, services: [idle, active], projectId: "one" })).toBe(20_000);
    expect(pollingInterval({ ...defaults, services: [idle, active], projectId: "two" })).toBe(2500);
  });
  it.each([[0, 2500], [2, 2500], [3, 5000], [6, 10_000], [100, 10_000]])("backs off unchanged active polls (%s)", (attempts, expected) => {
    expect(pollingInterval({ ...defaults, services: [active], attempts })).toBe(expected);
  });
  it.each([[0, 20_000, 2500], [1, 40_000, 5000], [2, 60_000, 10_000], [100, 60_000, 10_000]])("backs off failures (%s)", (failures, normal, fast) => {
    expect(pollingInterval({ ...defaults, failures })).toBe(normal);
    expect(pollingInterval({ ...defaults, services: [active], failures })).toBe(fast);
  });
  it.each([-1, -Infinity, NaN, 0.9])("bounds invalid failure counters: %s", (failures) => {
    expect(pollingInterval({ ...defaults, failures })).toBe(20_000);
  });
});
