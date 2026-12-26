import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Service } from "@/lib/dokploy";
import { observe } from "@/lib/site-publisher/history";
import { applyOpsAction, getOpsCenter, OpsInputError } from "./index";
import { plansFor } from "./actions";
import { rootCause } from "./health";

const backend = vi.hoisted(() => ({
  loadWorkspace: vi.fn(), applicationAction: vi.fn(), requireServiceOwnership: vi.fn(),
}));
const store = vi.hoisted(() => ({ queryLogs: vi.fn(), queryMetrics: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/dokploy", () => backend);
vi.mock("@/lib/store", () => store);

const shop = {
  id: "shop", appName: "shop", kind: "application", name: "Sales", status: "done",
  runtime: { health: "running" }, serverId: null, sourceType: "git",
  domains: [{ domainId: "front", uniqueConfigKey: 1, host: "shop.example.com", https: true }],
  deployments: [
    { createdAt: "2026-01-03", status: "done", rollbackId: "current" },
    { createdAt: "2026-01-02", status: "done", rollbackId: "previous" },
  ],
};
const action = { action: "playbook", serviceId: shop.id, playbook: "restart", dryRun: false, confirmed: true };
const options = (patch: object) => plansFor({ ...shop, ...patch } as Service).map(p => p.option.id);

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("SWITCHYARD_STORE_URL", "");
  backend.loadWorkspace.mockResolvedValue({ services: [shop] });
  store.queryLogs.mockResolvedValue([]);
  store.queryMetrics.mockResolvedValue([]);
  vi.stubGlobal("__switchyardTraefikScraper", { everOk: true, rings: new Map() });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("scoped health evidence", () => {
  it("does not attribute local telemetry to unknown servers or duplicate local app names", async () => {
    backend.loadWorkspace.mockResolvedValue({ services: [
      { ...shop, serverId: undefined, id: "unknown", appName: "unknown" },
      shop, { ...shop, id: "second" },
    ] });
    const report = await getOpsCenter(randomUUID());
    expect(store.queryMetrics).not.toHaveBeenCalled();
    expect(store.queryLogs).not.toHaveBeenCalled();
    expect(report.cards.map(card => card.status)).toEqual(Array(3).fill("Waiting for a check"));
  });

  it("counts only current, exact Traefik routes, excluding a similarly named service and outdated labels", async () => {
    const point = {
      ts: Date.now(), ingress: 0, egress: 0, c2xx: 2, c3xx: 0, c4xx: 0, c5xx: 0, durBuckets: {},
    };
    vi.stubGlobal("__switchyardTraefikScraper", { everOk: true, rings: new Map([
      ["shop-service-1@file", [point]],
      ["shop-service-2@file", [{ ...point, c5xx: 50 }]],
      ["other-shop-service-1@file", [{ ...point, c5xx: 100 }]],
    ]) });
    const view = await getOpsCenter(randomUUID());
    expect(view.cards[0]).toMatchObject({ requests: 2, errorPct: 0 });
    expect(view.alerts).toEqual([]);
    backend.loadWorkspace.mockResolvedValue({ services: [{ ...shop, domains: [] }] });
    expect((await getOpsCenter(randomUUID())).cards[0].requests).toBe(0);
  });

  it("drops stale routes after a domain change and preserves zero millisecond checks", async () => {
    const scope = randomUUID();
    const target = { serviceId: "shop", domainId: "front", url: "https://shop.example.com/" };
    await observe(scope, target, { sample: { at: Date.now(), ok: true, status: 200, latencyMs: 0 }, threshold: 3 });
    expect((await getOpsCenter(scope)).cards[0]).toMatchObject({ checks: 1, latencyMs: 0 });
    backend.loadWorkspace.mockResolvedValue({
      services: [{ ...shop, domains: [{ ...shop.domains[0], host: "new.example.com" }] }],
    });
    expect((await getOpsCenter(scope)).cards[0]).toMatchObject({ checks: 0, latencyMs: null });
  });

  it("excludes data predating creation of a new service reusing a name", async () => {
    const created = Date.now() - 5000;
    const scope = randomUUID();
    await observe(scope, { serviceId: "shop", domainId: "front", url: "https://shop.example.com/" }, {
      sample: { at: created - 1, ok: true, status: 200, latencyMs: 1 }, threshold: 3,
    });
    const point = { ts: created - 1, ingress: 0, egress: 0, c2xx: 2, c3xx: 0, c4xx: 0, c5xx: 0, durBuckets: {} };
    vi.stubGlobal("__switchyardTraefikScraper", { everOk: true, rings: new Map([["shop-service-1@file", [point]]]) });
    backend.loadWorkspace.mockResolvedValue({ services: [{ ...shop, createdAt: new Date(created).toISOString() }] });
    expect((await getOpsCenter(scope)).cards[0]).toMatchObject({ requests: 0, checks: 0 });
    expect(store.queryMetrics).toHaveBeenCalledWith("shop", created, expect.any(Number));
    expect(store.queryLogs).toHaveBeenCalledWith("shop", created, 50);
  });

  it("masks short and numeric credentials in service names, cards, alerts and digest exports", async () => {
    backend.loadWorkspace.mockResolvedValue({ services: [
      { ...shop, name: "Shop 7948", env: "DB_PASSWORD=7948" },
      { ...shop, id: "billing", kind: "database", name: "Sale nXj", databasePassword: "nXj" },
    ] });
    const report = await getOpsCenter(randomUUID());
    expect(report.cards.map(card => card.name)).toEqual(["Service", "Service"]);
    expect(JSON.stringify(report)).not.toMatch(/7948|nXj/);
  });

  it("does not diagnose ordinary TLS renewal dates or successful DNS lookups as failures", () => {
    expect(rootCause(["TLS certificate expires in 90 days", "DNS lookup succeeded", "Name resolution OK"])).toBeNull();
    expect(rootCause(["TLS certificate expired"])?.cause).toContain("certificate");
    expect(rootCause(["DNS lookup timed out"])?.cause).toContain("could not find");
  });
});

describe("recovery reservations and eligibility", () => {
  it.each([
    { status: "idle" }, { replicas: 0 }, { runtime: { desired: 0, health: "not-running" } },
    { runtime: { health: "checking" } }, { kind: "compose", status: "running", deployments: [] },
    { deployments: [...shop.deployments, { createdAt: "2026-01-03", status: "queued" }] },
    { deployments: [...shop.deployments, { createdAt: "", status: "running" }] },
    { deployments: [...shop.deployments, { createdAt: "2026-01-02T23:00:00-05:00", status: "running" }] },
  ])("withholds disruptive changes while idle, starting, scaled down or updating (%o)", patch => {
    expect(options(patch)).not.toContain("restart");
    expect(options(patch)).not.toContain("rollback");
  });

  it("does not select an ambiguous or malformed snapshot", () => {
    expect(options({ deployments: [shop.deployments[0], { ...shop.deployments[1], rollbackId: "current" }] }))
      .not.toContain("rollback");
    expect(options({ deployments: [shop.deployments[0], { ...shop.deployments[1], rollbackId: ["previous"] }] }))
      .not.toContain("rollback");
    expect(options({ deployments: [...shop.deployments, { ...shop.deployments[1], rollbackId: "tie" }] }))
      .not.toContain("rollback");
    expect(options({ deployments: [shop.deployments[0], { ...shop.deployments[1], rollbackId: "../other" }] }))
      .not.toContain("rollback");
  });

  it("blocks concurrent restarts by different admins without sharing their audit trails", async () => {
    const first = randomUUID();
    const second = randomUUID();
    let resume!: () => void;
    backend.applicationAction.mockImplementationOnce(() => new Promise<void>((resolve) => { resume = resolve; }));
    const running = applyOpsAction(first, action);
    await vi.waitFor(() => expect(backend.applicationAction).toHaveBeenCalledTimes(1));
    try {
      await expect(applyOpsAction(second, action)).rejects.toBeInstanceOf(OpsInputError);
      expect(backend.applicationAction).toHaveBeenCalledTimes(1);
      expect((await getOpsCenter(second)).audit.map(entry => entry.outcome)).toEqual(["failed"]);
    } finally {
      resume();
      await running;
    }
    expect((await getOpsCenter(first)).audit.map(entry => entry.outcome)).toEqual(["completed"]);
    await applyOpsAction(second, action);
    expect(backend.applicationAction).toHaveBeenCalledTimes(4);
  });
});
