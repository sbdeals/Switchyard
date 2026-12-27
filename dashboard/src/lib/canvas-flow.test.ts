import { describe, expect, it } from "vitest";
import type { AiNode, AiProbe } from "./ai-node";
import { aiCanvasGraph, buildCanvasFlow, classifyConnection } from "./canvas-flow";
import type { AppDeployment, ComposeService } from "./dokploy";
import { serializeServiceDescription } from "./service-notes";
import { buildServiceReferenceGraph, type ServiceReferenceGraph } from "./service-references";

function service(id: string, fields: Partial<ComposeService> = {}): ComposeService {
  return {
    id, name: id, appName: id, kind: "compose", status: "done",
    runtime: { health: "running", running: 1, total: 1 },
    projectId: "p", environmentId: "prod", env: null, domains: [], deployments: [],
    ...fields,
  } as ComposeService;
}

function deployment(status: string, createdAt = "2026-12-24"): AppDeployment {
  return { status, createdAt } as AppDeployment;
}

function graph(...pairs: [string, string][]): ServiceReferenceGraph {
  return {
    edges: pairs.map(([source, target]) => ({ source, target, kind: "reference", variables: ["HOST"] })),
    warnings: {},
  };
}

function pair(fields: Partial<ComposeService>) {
  return buildCanvasFlow([service("api"), service("db", fields)], graph(["api", "db"]));
}

describe("connection classification", () => {
  it.each([
    ["database", ["DATABASE_URL", "redis_url", "POSTGRES_PASSWORD", "PGHOST", "MYSQL_HOST", "MONGODB_URI",
      "REDISPORT", "MYSQLUSER", "MONGODATABASE"]],
    ["ai", ["OPENAI_API_KEY", "OLLAMA_BASE_URL", "llm_key", "VLLM_ENDPOINT"]],
    ["event", ["WEBHOOK_URL", "JOBS_QUEUE_URL", "KAFKA_HOST"]],
    ["http", ["API_URL", "NEXT_PUBLIC_SITE", "HTTP_PORT"]],
    ["data", ["S3_BUCKET", "DATA_PATH", "MINIO_ENDPOINT"]],
    ["env-ref", ["SHARED_TOKEN", "MAIL_KEY", "METADATA"]],
  ] as const)("classifies %s using whole tokens", (type, keys) => {
    for (const key of keys) expect(classifyConnection([key], "worker", "worker")).toBe(type);
  });

  it("uses role clues for inferred and generic references while preferring specific keys", () => {
    expect(classifyConnection(["HOST", "PORT"], "dashboard", "database")).toBe("database");
    expect(classifyConnection([], "input", "ai")).toBe("ai");
    expect(classifyConnection([], "trigger", "worker")).toBe("event");
    expect(classifyConnection([], "input", "worker")).toBe("data");
    expect(classifyConnection(["HOST"], "worker", "dashboard")).toBe("http");
    for (const keys of [["API_URL", "OPENAI_KEY"], ["OPENAI_KEY", "API_URL"]]) {
      expect(classifyConnection(keys, "worker", "dashboard")).toBe("ai");
    }
  });

  it("uses role overrides and preserves only graph keys on inferred and explicit wires", () => {
    const services = [
      service("source", { env: "X=private-value-${{worker.HOST}}\nY=redis://private-value@cache" }),
      service("worker", { description: serializeServiceDescription({ notes: "", role: "ai" }) }),
      service("cache"),
    ];
    const { wires } = buildCanvasFlow(services, buildServiceReferenceGraph(services));
    expect(wires).toMatchObject([
      { kind: "reference", type: "ai", variables: ["HOST"] },
      { kind: "inferred", type: "database", variables: [] },
    ]);
    expect(JSON.stringify(wires)).not.toContain("private-value");
  });
});

describe("wire health from endpoint evidence", () => {
  it("requires running runtime observations at both ends for healthy wires", () => {
    expect(pair({}).wires[0].health).toBe("healthy");
    const remote = pair({ runtime: undefined, status: "done" });
    expect(remote.wires[0]).toMatchObject({ health: "idle", reason: expect.stringContaining("live status unknown") });
    expect(remote.issues).toEqual([]);
    expect(remote.counts).toEqual({ healthy: 1, idle: 1, degraded: 0, error: 0 });
    const vanished = pair({ runtime: { health: "running", running: 0, total: 1 }, status: "done" });
    expect(vanished.wires[0]).toMatchObject({ health: "error", reason: expect.stringContaining("Not running") });
    expect(vanished.counts).toMatchObject({ healthy: 0, degraded: 1, error: 1 });
    expect(pair({ runtime: undefined, status: "idle" }).wires[0].health).toBe("idle");
    const stopped = pair({ runtime: { health: "not-running", running: 0, total: 0, desired: 0 } });
    expect(stopped.wires[0]).toMatchObject({ health: "idle", reason: expect.stringContaining("Stopped") });
    expect(stopped.issues).toEqual([]);
  });

  it("distinguishes failures, partial replicas and containers awaiting health checks", () => {
    const down = pair({ runtime: { health: "not-running", running: 0, total: 0, desired: 2 } });
    expect(down.wires[0]).toMatchObject({ health: "error", reason: expect.stringContaining("Not running") });
    expect(down.issues[0]).toMatchObject({ serviceId: "db", kind: "service", health: "error", tab: "logs" });
    const partial = pair({ runtime: { health: "degraded", running: 1, total: 2 } });
    expect(partial.wires[0]).toMatchObject({ health: "degraded", reason: expect.stringContaining("1/2 containers running") });
    const checking = pair({ runtime: { health: "checking", running: 0, total: 1 } });
    expect(checking.wires[0]).toMatchObject({ health: "degraded", reason: expect.stringContaining("checking its health") });
  });

  it("uses the newest deployment and distinguishes a failed rollout from a runtime outage", () => {
    const earlier = "2026-12-23";
    const recovered = pair({ status: "error", deployments: [deployment("error", earlier), deployment("done")] });
    expect(recovered.wires[0].health).toBe("healthy");
    const deployments = [deployment("error"), deployment("done", earlier)];
    const serving = pair({ deployments });
    expect(serving.wires[0].health).toBe("degraded");
    expect(serving.issues[0]).toMatchObject({ kind: "deployment", message: "Last deployment failed", tab: "logs" });
    expect(pair({ deployments, runtime: undefined }).wires[0].health).toBe("error");
    expect(pair({ status: "error", runtime: undefined }).wires[0].health).toBe("error");
  });

  it("surfaces real transitions and pending changes without assuming drift when unavailable", () => {
    for (const status of ["queued", "running", "restarting"]) {
      expect(pair({ deployments: [deployment(status)] }).wires[0].health).toBe("degraded");
    }
    expect(pair({ pendingAction: "restart" }).wires[0]).toMatchObject({
      health: "degraded", reason: expect.stringContaining("Restarting"),
    });
    const changed = pair({ pendingChanges: { count: 3, revision: "r" } });
    expect(changed.wires[0].health).toBe("degraded");
    expect(changed.issues[0]).toMatchObject({ kind: "pending", message: "3 changes not deployed", tab: "settings" });
    expect(pair({ pendingChanges: { unavailable: true } }).issues).toEqual([]);
  });

  it("flags missing and ambiguous references on the consumer without creating phantom hops", () => {
    const services = [
      service("api", { env: "DB=${{db.URL}}\nX=${{gone.HOST}}\nY=${{amb.KEY}}" }),
      service("db"), service("a", { name: "amb" }), service("b", { name: "amb" }),
    ];
    const flow = buildCanvasFlow(services, buildServiceReferenceGraph(services));
    expect(flow.wires).toMatchObject([{ source: "api", target: "db", health: "degraded" }]);
    expect(flow.nodes.get("api")).toMatchObject({ health: "degraded", tab: "variables" });
    expect(flow.issues.slice(0, 2)).toMatchObject([
      { kind: "reference", message: "Service not found · gone.HOST", tab: "variables" },
      { kind: "reference", message: "Ambiguous service · amb.KEY", tab: "variables" },
    ]);
  });

  it("separates actual failure from upstream and downstream warnings without cascading", () => {
    const services = [
      service("input"), service("worker", { status: "error", runtime: undefined }), service("db"), service("api"),
    ];
    const flow = buildCanvasFlow(services, graph(["input", "worker"], ["worker", "db"], ["db", "api"]));
    expect(flow.wires.map((wire) => wire.health)).toEqual(["error", "error", "healthy"]);
    expect(flow.issues).toMatchObject([
      { serviceId: "worker", health: "error", kind: "deployment" },
      { serviceId: "input", health: "degraded", kind: "downstream", message: expect.stringContaining("worker") },
      { serviceId: "db", health: "degraded", kind: "upstream", message: expect.stringContaining("worker") },
    ]);
    expect(flow.counts).toEqual({ error: 1, degraded: 2, healthy: 1, idle: 0 });
  });

  it("keeps direct failures ahead of drift and identifies inferred neighbor warnings", () => {
    const services = [
      service("worker", { pendingChanges: { count: 1, revision: "r" } }),
      service("cache", { status: "error", runtime: undefined }),
    ];
    const flow = buildCanvasFlow(services, {
      edges: [{ source: "worker", target: "cache", kind: "inferred" }], warnings: {},
    });
    expect(flow.wires[0].health).toBe("error");
    expect(flow.issues[0]).toMatchObject({ kind: "deployment", health: "error", serviceId: "cache" });
    expect(flow.nodes.get("worker")).toMatchObject({
      health: "degraded", tab: "settings",
      issues: [{ kind: "pending" }, { kind: "downstream", message: expect.stringContaining("(inferred)") }],
    });
  });
});

describe("AI node probes", () => {
  const project = { projectId: "p", name: "Demo", environments: [{ environmentId: "prod", name: "Production" }] };
  function snapshot(status?: AiProbe["status"], fields?: Partial<ComposeService>) {
    const model: AiNode = {
      id: "mini", name: "Local mini", providerType: "ollama", defaultModel: "llama3",
      endpointUrl: "http://private-host:11434", hasApiKey: true, projectId: "p", environmentId: "prod",
      connectedServiceIds: ["worker", "missing", "staging"],
      lastProbe: status && {
        status, checkedAt: "2026-12-20T09:00:00Z", reachable: status !== "offline", latencyMs: 100,
        models: ["unrelated-model"], error: "private-error",
      },
    };
    const services = [service("web"), service("worker", fields), service("staging", { environmentId: "staging" })];
    return buildCanvasFlow(services, graph(["web", "worker"]), aiCanvasGraph([model], [project], services));
  }

  it.each([
    ["online", "healthy"], ["offline", "error"], ["degraded", "degraded"], [undefined, "idle"],
  ] as const)("maps %s to %s on both model and wire without cascading to upstream wires", (status, health) => {
    const flow = snapshot(status);
    expect(flow.nodes.get("ai:mini")).toMatchObject({ health, role: "ai" });
    expect(flow.wires).toMatchObject([
      { source: "web", target: "worker", health: "healthy" },
      { source: "worker", target: "ai:mini", type: "ai", kind: "ai", variables: [], health },
    ]);
    expect(flow.paths).toEqual([["web", "worker", "ai:mini"], ["staging"]]);
    expect(JSON.stringify([flow.wires, flow.issues])).not.toMatch(/private-host|private-error|unrelated-model/);
    if (health === "error" || health === "degraded") {
      expect(flow.issues).toMatchObject([
        { kind: "probe", nodeId: "ai:mini", health },
        { kind: "downstream", serviceId: "worker", tab: "variables", health: "degraded" },
      ]);
    } else {
      expect(flow.issues).toEqual([]);
    }
  });

  it("keeps a failed consumer visible when its provider is online", () => {
    const flow = snapshot("online", { runtime: undefined, status: "error" });
    expect(flow.wires.map((wire) => wire.health)).toEqual(["error", "healthy"]);
    expect(flow.nodes.get("worker")).toMatchObject({ health: "error", tab: "logs" });
  });

  it("counts shared providers once and retains unconnected AI nodes", () => {
    const services = [service("api"), service("worker")];
    const model: AiNode = {
      id: "cluster", name: "Cluster", providerType: "vllm", defaultModel: "llama3",
      endpointUrl: "http://cluster:8000", hasApiKey: false, projectId: "p", environmentId: "prod",
      connectedServiceIds: ["api", "worker"],
      lastProbe: { status: "offline", checkedAt: "2026-12-20T09:00:00Z", reachable: false, latencyMs: 3, models: [] },
    };
    const other = { ...model, id: "other", name: "Other", connectedServiceIds: [], lastProbe: undefined };
    const flow = buildCanvasFlow(services, graph(), aiCanvasGraph([model, other], [project], services));
    expect(flow.counts).toEqual({ healthy: 0, degraded: 2, idle: 1, error: 1 });
    expect(flow.issues.map((issue) => issue.kind)).toEqual(["probe", "downstream", "downstream"]);
    expect(flow.paths).toEqual([["api", "ai:cluster"], ["worker", "ai:cluster"], ["ai:other"]]);
  });
});

describe("directed flow paths", () => {
  it("handles no services and ignores out-of-view endpoints", () => {
    expect(buildCanvasFlow([], graph())).toEqual({
      nodes: new Map(), wires: [], issues: [], paths: [], truncated: false,
      counts: { healthy: 0, degraded: 0, error: 0, idle: 0 },
    });
    const single = buildCanvasFlow([service("one", { pendingAction: "restart" })], graph(["one", "gone"]));
    expect(single.paths).toEqual([["one"]]);
    expect(single.wires).toEqual([]);
    expect(single.issues).toHaveLength(1);
  });

  it("follows forks through shared suffixes and includes disconnected components once", () => {
    const flow = buildCanvasFlow(
      ["a", "b", "c", "d", "e", "f", "g", "h"].map((id) => service(id)),
      graph(["a", "b"], ["a", "c"], ["b", "d"], ["c", "d"], ["d", "e"], ["f", "g"]),
    );
    expect(flow.paths).toEqual([["a", "b", "d", "e"], ["a", "c", "d", "e"], ["f", "g"], ["h"]]);
    expect(flow.counts.healthy).toBe(8);
    expect(flow.truncated).toBe(false);
  });

  it("ends cycles at the repeated service, even when an exit is listed first", () => {
    const flow = buildCanvasFlow(
      ["end", "a", "b", "x", "y", "z"].map((id) => service(id)),
      graph(["a", "b"], ["b", "a"], ["b", "end"], ["x", "y"], ["y", "z"], ["z", "y"]),
    );
    expect(flow.paths).toEqual([["x", "y", "z", "y"], ["a", "b", "a"], ["a", "b", "end"]]);
    expect(flow.counts.healthy).toBe(6);
  });

  it("keeps connected paths visible when many isolated services appear first", () => {
    const isolated = Array.from({ length: 130 }, (_, index) => service(String(index)));
    const flow = buildCanvasFlow(
      [...isolated, service("constructor"), service("worker")], graph(["constructor", "worker"]),
    );
    expect(flow.truncated).toBe(true);
    expect(flow.paths[0]).toEqual(["constructor", "worker"]);
    expect(flow.counts.healthy).toBe(132);
  });

  it("bounds exponential path enumeration without losing wires or isolated issues", () => {
    const services = Array.from({ length: 20 }, (_, index) => service(String(index)));
    const pairs = services.flatMap((from, index) =>
      services.slice(index + 1).map((to): [string, string] => [from.id, to.id]));
    const flow = buildCanvasFlow([...services, service("extra", { pendingAction: "restart" })], graph(...pairs));
    expect(flow.truncated).toBe(true);
    expect(flow.paths).toHaveLength(128);
    expect(flow.wires).toHaveLength(pairs.length);
    expect(flow.issues).toMatchObject([{ serviceId: "extra", kind: "service" }]);
  });
});
