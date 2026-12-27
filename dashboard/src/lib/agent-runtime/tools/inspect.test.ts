import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contextRedactor } from "../../context-graph/redact";
import type { ServiceContextNode } from "../../context-graph/types";
import { readDeploymentRuntimeLogs, readServiceStats } from "../../docker";
import {
  listTemplates, loadWorkspace, readDeploymentLogs, readMounts, request, type Service,
} from "../../dokploy";
import { checkDomainStatus } from "../../domain-status-network";
import { queryMetrics } from "../../store";
import { getHttpMetrics } from "../../traefik-metrics";
import { forbidden } from "../errors";
import type { ToolContext } from "./contract";
import { inspectTools } from "./inspect";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ unstable_rethrow: vi.fn() }));
vi.mock("../../docker", () => ({ readDeploymentRuntimeLogs: vi.fn(), readServiceStats: vi.fn() }));
vi.mock("../../dokploy", () => ({
  loadWorkspace: vi.fn(), request: vi.fn(), listTemplates: vi.fn(), readDeploymentLogs: vi.fn(), readMounts: vi.fn(),
}));
vi.mock("../../domain-status-network", () => ({ checkDomainStatus: vi.fn() }));
vi.mock("../../store", () => ({ queryMetrics: vi.fn() }));
vi.mock("../../traefik-metrics", () => ({ getHttpMetrics: vi.fn() }));

const now = Date.parse("2026-10-03T16:30:00Z");
const createdAt = "2026-08-02T08:00:00Z";
const domain = { host: "shop.example", https: true, domainId: "route", path: "/", uniqueConfigKey: 17, port: 8000 };
const app = "Shop";
const node: ServiceContextNode = {
  name: app, serviceId: "shop-id", appName: "stack-shop", environmentId: "prod",
  kind: "application", status: "done", health: "running", trust: "data-only",
  domains: [domain.host], sourceType: "git", dockerImage: null, deployments: [],
  pending: { status: "unavailable", count: null },
  envShape: [{ scope: "service", key: "PAYMENT_KEY", isPresent: true, isSecretLikely: true, maskedPreview: "[REDACTED]" }],
};
const service = {
  name: app, id: node.serviceId, appName: node.appName, kind: "application", status: "done", serverId: null,
  projectId: "retail", projectName: "Retail", environmentId: "prod", environmentName: "Production",
  env: "PAYMENT_KEY=workspace-canary", description: "Public shop workspace-canary", createdAt,
  domains: [domain], repository: "https://user:git-canary@host.example/team/shop?signature=query-canary", branch: "main",
  ports: [{ publishedPort: 443, targetPort: 8000, protocol: "tcp" }],
  deployments: [
    { deploymentId: "old", title: "Older deployment", status: "done", createdAt },
    { deploymentId: "new", title: "Release workspace-canary", status: "error", createdAt: "2026-09-01T22:00:00Z",
      metadata: { author: "L. Chen", trigger: "webhook" } },
  ],
} as unknown as Service;

function context(nodes: ServiceContextNode[] = [node]): ToolContext {
  const cursor = { snapshotId: "snap", viewId: "view", sequence: 1, graphRevision: "rev", policyRevision: "policy" };
  const scope = { projectId: "retail", environmentId: "prod" };
  return {
    ...scope, projectName: "Retail", actorId: "user", role: "viewer", driverId: "builtin", sessionId: "chat",
    callId: "look", signal: new AbortController().signal, fields: {}, environment: () => scope.environmentId,
    service: vi.fn(ref => nodes.find(s => s.name === ref || s.serviceId === ref) ?? forbidden()),
    redact: contextRedactor(["workspace-canary"]),
    requestStatus: vi.fn(id => id === "known" ? "pending approval" : undefined),
    snapshot: { ...cursor, cursor, scope, services: nodes, asOf: new Date(now).toISOString(),
      logs: [], edges: [], pendingChanges: node.pending },
  };
}

function workspace(...services: Service[]) {
  vi.mocked(loadWorkspace).mockResolvedValue({ projects: [], services });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(Date, "now").mockReturnValue(now);
  workspace(service);
});
afterEach(() => { vi.restoreAllMocks(); });

describe("Scoped app inspection", () => {
  it("lists only the current snapshot and refuses a cross-scope or unsigned context", async () => {
    const ctx = context();
    const { text } = await inspectTools.list_apps({}, ctx);
    expect(text).toContain("Shop (application), runtime running, deployment done");
    expect(text).toContain("shop.example");
    expect(text).toContain("shop-id");
    expect(loadWorkspace).not.toHaveBeenCalled();
    await expect(inspectTools.list_apps({}, { ...ctx, actorId: "" })).rejects.toMatchObject({ status: 403 });
    await expect(inspectTools.list_apps({}, { ...ctx, projectId: "other" })).rejects.toMatchObject({ status: 403 });
    await expect(inspectTools.app_details({}, ctx)).rejects.toMatchObject({ status: 400 });
    await expect(inspectTools.app_numbers({ app: " " }, ctx)).rejects.toMatchObject({ status: 400 });
    await expect(inspectTools.read_logs({ app: "Unknown" }, ctx)).rejects.toMatchObject({ status: 403 });
    expect(loadWorkspace).not.toHaveBeenCalled();
    expect(readDeploymentRuntimeLogs).not.toHaveBeenCalled();
  });

  it("exposes relationships, variable names, source and storage without credentials or file contents", async () => {
    const ctx = context([node, { ...node, name: "Ledger", serviceId: "db", appName: "db" }]);
    ctx.snapshot.edges.push({ source: node.serviceId, target: "db", kind: "reference" });
    vi.mocked(readMounts).mockResolvedValue([{ type: "file", mountId: "file", mountPath: "/data/index.html",
      content: "content-canary", filePath: "file-canary", hostPath: "host-canary", volumeName: null }]);
    const { text } = await inspectTools.app_details({ app }, ctx);
    expect(ctx.service).toHaveBeenCalledWith(app);
    expect(loadWorkspace).toHaveBeenCalledWith({
      scope: ctx.snapshot.scope, serviceIds: ["shop-id"], includeRuntime: false,
    });
    expect(readMounts).toHaveBeenCalledWith("application", "shop-id");
    for (const value of ["Uses Ledger", "PAYMENT_KEY", "host.example/team/shop", "/data/index.html", "Latest deployment error"]) {
      expect(text).toContain(value);
    }
    expect(text).not.toMatch(/canary|Older deployment/);
  });

  it.each([{ projectId: "other" }, { environmentId: "other" }, { appName: "replacement" }])(
    "refuses a target that changed before the scoped read (%j)", async change => {
      workspace({ ...service, ...change });
      await expect(inspectTools.read_logs({ app }, context())).rejects.toMatchObject({ status: 403 });
      expect(readDeploymentRuntimeLogs).not.toHaveBeenCalled();
    },
  );

  it("reads owned runtime logs with literal runtime masks, ANSI removal and line limits", async () => {
    const ctx = context();
    const lines = Array.from({ length: 255 }, (_, i) => ({ text: "line " + i, ts: now + i }));
    lines[253].text = "leak runtime-\u001b[31mcanary workspace-canary";
    vi.mocked(readDeploymentRuntimeLogs).mockResolvedValue({ lines, truncated: false, containers: 2, secrets: ["runtime-canary"] });
    const { text } = await inspectTools.read_logs({ app, lines: 1000 }, ctx);
    expect(readDeploymentRuntimeLogs).toHaveBeenCalledWith(node.appName, expect.objectContaining({ since: Date.parse(createdAt) }),
      new Set([node.appName]), ctx.signal, "context-graph");
    expect(text).toContain("line 254");
    expect(text).not.toMatch(/line 54\b|canary|\u001b/);
    expect(text.match(/^\| /gm)).toHaveLength(200);
    expect(readDeploymentLogs).not.toHaveBeenCalled();
  });

  it("reads the latest deployment of this service, scrubbing a large build before returning the tail", async () => {
    vi.mocked(readDeploymentLogs).mockResolvedValue("x".repeat(280_000) + "\nBuild failed\nworkspace-canary\n");
    const { text } = await inspectTools.read_logs({ app, kind: "deployment" }, context());
    expect(readDeploymentLogs).toHaveBeenCalledWith("new");
    expect(readDeploymentRuntimeLogs).not.toHaveBeenCalled();
    expect(text).toContain("Build failed");
    expect(text).not.toContain("canary");
    expect(text.length).toBeLessThan(16_000);
  });

  it("drops oversized lines intact and masks service values changed since the snapshot", async () => {
    workspace({ ...service, env: "COLOR=changed-canary" });
    const lines = ["Error near changed-canary", "too long ".repeat(3000), "Stopped"].map(text => ({ text, ts: now }));
    vi.mocked(readDeploymentRuntimeLogs).mockResolvedValue({ lines, truncated: false, containers: 1 });
    const { text } = await inspectTools.read_logs({ app }, context());
    expect(text).toContain("Error near");
    expect(text).toContain("Stopped");
    expect(text).toContain("omitted");
    expect(text).not.toMatch(/canary|too long/);
  });

  it("distinguishes an unavailable container from one with an empty log", async () => {
    const read = vi.mocked(readDeploymentRuntimeLogs);
    read.mockResolvedValueOnce({ lines: [], truncated: false, containers: 0 })
      .mockResolvedValueOnce({ lines: [], truncated: false, containers: 1 });
    expect((await inspectTools.read_logs({ app }, context())).ok).toBe(false);
    expect((await inspectTools.read_logs({ app }, context())).ok).toBe(true);
  });

  it("never reads local containers or samples for remote, unknown or ambiguous app names", async () => {
    for (const serverId of ["remote", undefined, null]) {
      workspace({ ...service, serverId });
      const ctx = serverId === null ? context([node, { ...node, serviceId: "other" }]) : context();
      expect((await inspectTools.read_logs({ app }, ctx)).ok).toBe(false);
      expect((await inspectTools.app_numbers({ app, time: "day" }, ctx)).text).toContain("unknown");
    }
    for (const read of [readDeploymentRuntimeLogs, readServiceStats, queryMetrics, getHttpMetrics]) expect(read).not.toHaveBeenCalled();
  });

  it("sends only the stored route to the dashboard probe, ignoring any supplied address", async () => {
    vi.mocked(request).mockResolvedValueOnce([{ environments: [{ applications: [{ applicationId: "shop-id" }] }] }])
      .mockResolvedValueOnce({ applicationId: "shop-id", domains: [domain] });
    vi.mocked(checkDomainStatus).mockResolvedValue({
      checkedAt: new Date(now).toISOString(), level: "error", dns: { addresses: [], matchesExpected: null },
      reachability: { statusCode: 503 }, reasons: ["HTTP 503"],
    });
    const { text } = await inspectTools.check_app({ app, host: "foreign.example" }, context());
    expect(checkDomainStatus).toHaveBeenCalledWith(expect.objectContaining({
      serviceId: "shop-id", domainId: "route", host: "shop.example", path: "/", https: true,
    }));
    expect(text).toContain("HTTP 503");
    expect(text).not.toContain("foreign");
  });

  it("does not probe a replaced route or a missing address", async () => {
    vi.mocked(request).mockResolvedValueOnce([{ environments: [{ applications: [{ applicationId: "shop-id" }] }] }])
      .mockResolvedValueOnce({ applicationId: "shop-id", domains: [{ ...domain, host: "other.example" }] });
    await expect(inspectTools.check_app({ app }, context())).rejects.toMatchObject({ status: 403 });
    const { text } = await inspectTools.check_app({ app }, context([{ ...node, domains: [] }]));
    expect(text).toContain("No active");
    expect(checkDomainStatus).not.toHaveBeenCalled();
  });

  it("ranks catalogue results by purpose and name, caps results and distinguishes unavailable data", async () => {
    vi.mocked(listTemplates).mockResolvedValue(Array.from({ length: 12 }, (_, i) => ({
      id: "id-" + i, name: i === 11 ? "Photos" : "Archive", tags: ["photos"], description: "workspace-canary",
      version: "1", logo: "", links: { github: "" },
    })));
    const { text } = await inspectTools.find_in_catalogue({ words: "photos" }, context());
    expect(text.split("\n")).toHaveLength(8);
    expect(text.startsWith("- Photos (ID id-11)")).toBe(true);
    expect(text).not.toContain("canary");
    vi.mocked(listTemplates).mockResolvedValue([]);
    expect((await inspectTools.find_in_catalogue({ words: "photos" }, context())).ok).toBe(false);
  });

  it("orders deployments newest first, preserves commit attribution and excludes unrelated services", async () => {
    workspace(service, { ...service, id: "new-service", name: "Outside" });
    const { text } = await inspectTools.recent_activity({}, context());
    expect(text.indexOf("Release")).toBeLessThan(text.indexOf("Older deployment"));
    expect(text).toContain("trigger webhook, commit author L. Chen");
    expect(text).not.toMatch(/canary|Outside/);
  });

  it("looks up approval status only in the supplied chat", async () => {
    const ctx = context();
    expect(await inspectTools.check_request({ id: "known" }, ctx)).toEqual({ ok: true, text: "pending approval" });
    expect((await inspectTools.check_request({ id: "other" }, ctx)).ok).toBe(false);
    expect(ctx.requestStatus).toHaveBeenCalledWith("other");
    expect(loadWorkspace).not.toHaveBeenCalled();
  });

  it("combines exact owned route labels with current and recorded Docker measurements", async () => {
    const point = { ingress: 0, egress: 0, c2xx: 4, c3xx: 0, c4xx: 1, c5xx: 1, total: 6, errorRate: 16.7,
      ts: now - 45 * 60_000, p50: 100, p90: 120, p95: 150, p99: 160 };
    vi.mocked(getHttpMetrics).mockReturnValue({ available: true, points: [point, { ...point, ts: now - 60_000 }] });
    const sample = { cpu: 5, memUsed: 1048576, memLimit: 0, memPct: 0, ts: now };
    vi.mocked(readServiceStats).mockResolvedValue({ status: "running", containers: 1, sample });
    vi.mocked(queryMetrics).mockResolvedValue([{ ...sample, cpu: 12 }]);
    const { text } = await inspectTools.app_numbers({ app, time: "hour" }, context());
    expect(getHttpMetrics).toHaveBeenCalledWith("stack-shop", 60, new Set(["stack-shop-service-17@file"]));
    expect(queryMetrics).toHaveBeenCalledWith(node.appName, now - 3_600_000, now);
    expect(readServiceStats).toHaveBeenCalledWith(node.appName, new Set([node.appName]));
    for (const value of ["12 HTTP requests, 2 4xx, 2 5xx", "150 ms", "15h 6", "16h 6", "CPU now 5%", "peak 12%", "Memory now 1 MiB"]) {
      expect(text).toContain(value);
    }
  });

  it("compares traffic without reporting missing samples as zero or reading a previous service's history", async () => {
    workspace({ ...service, createdAt: new Date(now - 90_000).toISOString() });
    vi.mocked(getHttpMetrics).mockReturnValue({ available: true, points: [] });
    const { text } = await inspectTools.app_numbers({ time: "day" }, context());
    expect(getHttpMetrics).toHaveBeenCalledWith(node.appName, 1.5, expect.any(Set));
    expect(text).toContain("HTTP requests unknown");
    expect(text).not.toContain("0 HTTP requests");
    expect(readServiceStats).not.toHaveBeenCalled();
  });

  it.each(["day", "today"])("uses the actual %s boundary for the selected window", async time => {
    const since = time === "day" ? now - 86_400_000 : new Date(now).setHours(0, 0, 0, 0);
    vi.mocked(getHttpMetrics).mockReturnValue({ available: false, points: [] });
    const { text } = await inspectTools.app_numbers({ time }, context());
    expect(text).toContain(new Date(since).toISOString());
    expect(text).toContain("requests unknown");
    expect(getHttpMetrics).toHaveBeenCalledWith(node.appName, (now - since) / 60_000, expect.any(Set));
  });

  it("keeps provider failures private and respects cancellation before I/O", async () => {
    vi.mocked(readDeploymentLogs).mockRejectedValue(new Error("provider-canary"));
    const output = await inspectTools.read_logs({ app, kind: "deployment" }, context());
    expect(output.ok).toBe(false);
    expect(output.text).not.toContain("provider-canary");
    await expect(inspectTools.find_in_catalogue({ words: "photos" }, { ...context(), signal: AbortSignal.abort() })).rejects.toThrow();
    expect(listTemplates).not.toHaveBeenCalled();
  });
});
