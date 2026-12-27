import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseOpsAction, plansFor } from "./actions";
import { applyOpsAction, getOpsCenter, OpsAccessError, OpsInputError } from ".";
import { DEFAULT_BUDGETS } from "./model";
import type { Service } from "@/lib/dokploy";

const backend = vi.hoisted(() => ({
  applicationAction: vi.fn(), applyDeployOptions: vi.fn(), composeAction: vi.fn(),
  databaseAction: vi.fn(), loadWorkspace: vi.fn(), rollbackToDeployment: vi.fn(),
  requireServiceOwnership: vi.fn(),
}));
const history = vi.hoisted(() => ({
  getProbeHistory: vi.fn(), queryMetrics: vi.fn(), queryLogs: vi.fn(), getHttpMetrics: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/dokploy", () => backend);
vi.mock("@/lib/site-publisher/history", () => history);
vi.mock("@/lib/store", () => history);
vi.mock("@/lib/traefik-metrics", () => history);

const shop = {
  kind: "application", id: "shop", name: "Shop", appName: "managed-shop", sourceType: "git",
  projectId: "retail", environmentId: "live", serverId: null,
  status: "done", memoryLimit: "536870912", env: "SECRET=secret-123", command: "show secret-123",
  runtime: { health: "running", running: 1, total: 1 },
  deployments: [
    { createdAt: "2026-01-01", status: "done", rollbackId: "old" },
    { createdAt: "2026-01-04", status: "error", rollbackId: "failed" },
    { createdAt: "2026-01-05", status: "done", rollbackId: "current" },
    { createdAt: "2026-01-03", status: "done", rollbackId: null },
    { createdAt: "2026-01-02", status: "done", rollbackId: "last-working" },
  ],
};
const preview = { action: "playbook", playbook: "restart", serviceId: "shop", dryRun: true };
const approved = { ...preview, dryRun: false, confirmed: true };
let scope: string;
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("SWITCHYARD_STORE_URL", "");
  scope = randomUUID();
  backend.loadWorkspace.mockResolvedValue({ services: [shop] });
  history.queryLogs.mockResolvedValue([]);
  history.queryMetrics.mockResolvedValue([]);
  history.getHttpMetrics.mockReturnValue({ points: [] });
  history.getProbeHistory.mockResolvedValue([]);
});
afterEach(() => vi.unstubAllEnvs());

describe("strict command validation", () => {
  it.each([
    null, [], Object.create(preview), { ...approved, confirmed: "true" },
    { ...approved, dryRun: "false" }, { ...preview, confirmed: true },
    { ...approved, role: "owner" }, { ...approved, playbook: "constructor" },
    { ...approved, serviceId: "../other" }, { ...approved, playbook: "restart;rm" },
    { ...approved, rollbackId: "other" }, { action: "acknowledge", alertId: "<img>" },
    JSON.parse('{"action":"acknowledge","alertId":"shop","__proto__":{}}'),
  ])("rejects unrecognized or unsafe fields before accessing services", async (input) => {
    await expect(applyOpsAction(scope, input)).rejects.toBeInstanceOf(OpsInputError);
    expect(backend.loadWorkspace).not.toHaveBeenCalled();
  });
  it.each([
    { uptimePct: 0 }, { uptimePct: NaN }, { uptimePct: 101 },
    { latencyMs: 60001 }, { latencyMs: 0.1 }, { latencyMs: "50" },
    { errorPct: -1 }, { errorPct: Infinity }, { unknown: 1 },
  ])("rejects invalid budgets", (patch) => {
    expect(() => parseOpsAction({ action: "budgets", budgets: { ...DEFAULT_BUDGETS, ...patch } })).toThrow(OpsInputError);
  });
});

describe("account-scoped operations telemetry", () => {
  it("requires running containers and a settled rollout for a green card", async () => {
    expect((await getOpsCenter(scope)).cards[0].health).toBe("green");
    backend.loadWorkspace.mockResolvedValue({ services: [{ ...shop, runtime: { ...shop.runtime, running: 0 } }] });
    expect((await getOpsCenter(scope)).cards[0]).toMatchObject({ health: "red", status: "Stopped" });
    backend.loadWorkspace.mockResolvedValue({ services: [{ ...shop, deployments: [
      ...shop.deployments, { createdAt: "2026-01-06", status: "queued" },
    ] }] });
    expect((await getOpsCenter(scope)).cards[0]).toMatchObject({ health: "amber", status: "Queued" });
  });

  it("combines current runtime, fresh samples, probes, traffic and fixed diagnoses", async () => {
    history.getProbeHistory.mockResolvedValue([
      { serviceId: "shop", at: Date.now(), ok: true, latencyMs: 100 },
      { serviceId: "shop", at: Date.now() - 90_000_000, ok: false, latencyMs: 100 },
      { serviceId: "secret-123", at: Date.now(), ok: false, latencyMs: 20 },
    ]);
    history.queryLogs.mockResolvedValue([{ text: "OOMKilled secret-123" }]);
    history.queryMetrics.mockResolvedValue([{ cpu: 12, memPct: 91 }]);
    history.getHttpMetrics.mockReturnValue({ points: [{ total: 100, p95: 500, c5xx: 0 }] });
    const report = await getOpsCenter(scope);
    expect(report.cards).toEqual([expect.objectContaining({
      name: "Shop", health: "amber", memoryPct: 91, cpuPct: 12, requests: 100, checks: 1, uptimePct: 100, latencyMs: 500,
    })]);
    expect(report.digest.text).toContain("out of memory");
    expect(history.queryLogs).toHaveBeenCalledWith("managed-shop", expect.any(Number), 50);
    expect(history.getProbeHistory).toHaveBeenCalledWith(scope, expect.any(Function));
    expect(JSON.stringify(report)).not.toMatch(/secret-123|last-working|managed-shop|OOMKilled/);
  });
  it("keeps local data out of remote services and blocks unsafe names in exports", async () => {
    backend.loadWorkspace.mockResolvedValue({ services: [
      { ...shop, serverId: "remote", name: "[x](javascript:secret-123)" },
      { ...shop, serverId: "remote", id: "app2", name: "secret-123" },
    ] });
    const report = await getOpsCenter(scope);
    expect(JSON.stringify(report)).not.toMatch(/secret-123|javascript/);
    expect(history.queryMetrics).not.toHaveBeenCalled();
    expect(history.queryLogs).not.toHaveBeenCalled();
    expect(history.getHttpMetrics).not.toHaveBeenCalled();
  });
  it("rechecks the current workspace for acknowledgments and prior audit entries", async () => {
    history.getProbeHistory.mockResolvedValue([{ serviceId: "shop", at: Date.now(), ok: false, latencyMs: 500 }]);
    const alertId = (await getOpsCenter(scope)).alerts[0].id;
    await applyOpsAction(scope, preview);
    await applyOpsAction(scope, { action: "acknowledge", alertId });
    expect((await getOpsCenter(scope)).alerts[0].acknowledged).toBe(true);
    const other = await getOpsCenter(randomUUID());
    expect(other.alerts[0].acknowledged).toBe(false);
    expect(other.audit).toEqual([]);
    backend.loadWorkspace.mockResolvedValue({ services: [] });
    await expect(applyOpsAction(scope, { action: "acknowledge", alertId })).rejects.toThrow(OpsInputError);
    expect((await getOpsCenter(scope)).audit).toEqual([]);
  });
});

describe("remediation", () => {
  it("refuses an unrecognized target for preview and execution", async () => {
    for (const input of [preview, approved]) {
      await expect(applyOpsAction(scope, { ...input, serviceId: "other" })).rejects.toThrow(OpsAccessError);
    }
    expect(backend.requireServiceOwnership).not.toHaveBeenCalled();
    expect(backend.applicationAction).not.toHaveBeenCalled();
  });
  it("only audits a preview, then rechecks ownership before restarting", async () => {
    const response = await applyOpsAction(scope, preview);
    expect(response.result?.message).toMatch(/Stop and start/);
    expect(backend.applicationAction).not.toHaveBeenCalled();
    expect((await getOpsCenter(scope)).audit[0].outcome).toBe("preview");
    await applyOpsAction(scope, approved);
    expect(backend.loadWorkspace).toHaveBeenLastCalledWith({ serviceIds: ["shop"] });
    expect(backend.requireServiceOwnership).toHaveBeenCalledWith("application", "shop",
      { projectId: "retail", environmentId: "live" });
    expect(backend.applicationAction.mock.calls).toEqual([["shop", "stop"], ["shop", "start"]]);
    expect((await getOpsCenter(scope)).audit[0].outcome).toBe("completed");
  });
  it("uses engine-specific restart calls for databases and compose", async () => {
    backend.loadWorkspace.mockResolvedValueOnce({ services: [{ ...shop, kind: "database", engine: "postgres" }] });
    await applyOpsAction(scope, approved);
    backend.loadWorkspace.mockResolvedValueOnce({ services: [{ ...shop, kind: "compose" }] });
    await applyOpsAction(scope, approved);
    expect(backend.databaseAction.mock.calls).toEqual([["postgres", "shop", "stop"], ["postgres", "shop", "start"]]);
    expect(backend.composeAction.mock.calls).toEqual([["shop", "stop"], ["shop", "start"]]);
  });
  it("rejects a role change before the first mutation and records a failed attempt", async () => {
    backend.requireServiceOwnership.mockRejectedValue(Object.assign(new Error("secret-123"), { status: 403 }));
    await expect(applyOpsAction(scope, approved)).rejects.toThrow(OpsAccessError);
    expect(backend.applicationAction).not.toHaveBeenCalled();
    expect((await getOpsCenter(scope)).audit[0].outcome).toBe("failed");
  });
  it("does not leak exceptions to the caller or audit log", async () => {
    backend.applicationAction.mockRejectedValue(new Error("secret-123"));
    await expect(applyOpsAction(scope, approved)).rejects.toThrow("Action could not be confirmed");
    const { audit } = await getOpsCenter(scope);
    expect(audit[0].outcome).toBe("failed");
    expect(JSON.stringify(audit)).not.toContain("secret-123");
  });
  it("reserves the operation before dispatch and refuses duplicate concurrent restarts", async () => {
    let finish!: () => void;
    backend.applicationAction.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const run = applyOpsAction(scope, approved);
    await vi.waitFor(() => expect(backend.applicationAction).toHaveBeenCalled());
    expect((await getOpsCenter(scope)).audit[0].outcome).toBe("started");
    await expect(applyOpsAction(scope, approved)).rejects.toThrow(OpsInputError);
    finish();
    await run;
    expect(backend.applicationAction).toHaveBeenCalledTimes(2);
  });
  it("selects only an older successful snapshot with a restore handle", async () => {
    const request = { ...approved, playbook: "rollback" };
    await applyOpsAction(scope, { ...preview, playbook: "rollback" });
    expect(backend.rollbackToDeployment).not.toHaveBeenCalled();
    await applyOpsAction(scope, request);
    expect(backend.rollbackToDeployment).toHaveBeenCalledWith("last-working");
    backend.loadWorkspace.mockResolvedValue({ services: [{ ...shop, deployments: [] }] });
    await expect(applyOpsAction(scope, request)).rejects.toThrow(OpsInputError);
    expect(backend.rollbackToDeployment).toHaveBeenCalledTimes(1);
  });
  it("limits cache changes to clean future builds and recommends memory without altering it", async () => {
    await applyOpsAction(scope, { ...approved, playbook: "flush-cache" });
    expect(backend.applyDeployOptions).toHaveBeenCalledWith("shop", { kind: "clean-cache", enabled: true });
    const response = await applyOpsAction(scope, { ...approved, playbook: "memory" });
    expect(response.result?.message).toContain("512 to 640 MB");
    expect(backend.applicationAction).not.toHaveBeenCalled();
    expect(backend.databaseAction).not.toHaveBeenCalled();
  });
  it("hides unsafe options during updates and on scaled-down services", () => {
    const ids = (patch: object) => plansFor({ ...shop, ...patch } as Service).map((plan) => plan.option.id);
    expect(ids({ deployments: [{ status: "running", createdAt: "2026-03-01" }] })).toEqual(["memory"]);
    expect(ids({ replicas: 0 })).not.toContain("restart");
    expect(ids({ kind: "database", engine: "redis" })).toEqual(["memory", "restart"]);
    expect(ids({ sourceType: "docker" })).not.toContain("flush-cache");
  });
});
