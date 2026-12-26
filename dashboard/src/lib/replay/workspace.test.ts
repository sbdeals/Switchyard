import { describe, expect, it } from "vitest";
import type { AppDeployment, Service } from "../dokploy";
import { deploymentMarks, recordWorkspace, recordingKey, replayGraph, scopedServices } from "./workspace";

const now = Date.UTC(2026, 4, 15);
const iso = (offset: number) => new Date(now + offset).toISOString();
const api = {
  kind: "application", name: "API", id: "api", appName: "api-SENTINEL", projectId: "shop",
  projectName: "SENTINEL", environmentId: "prod", environmentName: "SENTINEL", serverId: null,
  sourceType: "docker", dockerImage: "private.registry/SENTINEL/node:20", createdAt: iso(-1),
  env: "TOKEN=SENTINEL", description: "SENTINEL", command: "SENTINEL", webhookUrl: "SENTINEL",
  domains: [{ host: "SENTINEL.test", path: "/SENTINEL" }, { host: " " }],
  runtime: { health: "running", running: 2, total: 2, desired: 2 }, runtimeObservedAt: now,
  deployments: [{
    deploymentId: "SENTINEL", status: "done", title: "SENTINEL", description: "SENTINEL",
    createdAt: iso(0), startedAt: iso(1), finishedAt: iso(2), rollbackId: "SENTINEL", commit: null,
  }],
} as Service;
const db = {
  ...api, id: "db", name: "Orders", appName: "orders-SENTINEL", kind: "database",
  databasePassword: "SENTINEL", engine: "postgres", deployments: undefined,
  runtime: { health: "not-running", running: 0, total: 0, desired: 0 },
} as Service;

describe("workspace projection for replay", () => {
  it("filters both ends of links, counts warnings and drops all configuration and deploy text", () => {
    const services = scopedServices([
      api, db, { ...api, id: "stage", environmentId: "stage" }, { ...db, id: "other", projectId: "another" },
    ], "shop", "prod");
    const graph = replayGraph(services, {
      edges: [
        { source: "api", target: "db", kind: "reference", variables: ["SENTINEL"] },
        { source: "api", target: "stage", kind: "inferred" },
        { source: "other", target: "db", kind: "inferred" },
        { source: "api", target: "api", kind: "inferred" },
      ],
      warnings: {
        api: [{ reason: "missing", variable: "SENTINEL", serviceName: "SENTINEL" }],
        other: [{ reason: "ambiguous", variable: "SENTINEL", serviceName: "SENTINEL" }],
      },
    });
    expect(graph.nodes).toMatchObject([
      { id: "api", icon: "node", routes: 1, warnings: 1 },
      { id: "db", icon: "postgres", routes: 0, warnings: 0 },
    ]);
    expect(graph.edges).toEqual([{ source: "api", target: "db", kind: "reference" }]);
    const deploys = deploymentMarks(services);
    const observations = recordWorkspace([], services);
    expect(JSON.stringify({ graph, deploys, observations })).not.toContain("SENTINEL");
    expect(deploys).toEqual([
      { id: "api", ts: now, mark: "queued" }, { id: "api", ts: now + 1, mark: "started" },
      { id: "api", ts: now + 2, mark: "succeeded" },
    ]);
    expect(observations[1]).toMatchObject({ id: "db", health: "scaled", running: 0, total: 0 });
  });

  it("changes the recording key on ownership, locality or identity changes, but tolerates reordering and renames", () => {
    const key = recordingKey([api, db]);
    expect(recordingKey([db, { ...api, name: "New name", runtimeObservedAt: now + 1 }])).toBe(key);
    expect(recordingKey([db])).not.toBe(key);
    for (const patch of [
      { projectId: "other" }, { environmentId: "stage" }, { serverId: "remote" }, { serverId: undefined },
      { appName: "renamed" }, { createdAt: iso(3) }, { id: "recreated" },
    ]) expect(recordingKey([db, { ...api, ...patch }])).not.toBe(key);
    expect(recordingKey([api, { ...db, engine: "redis" } as Service])).not.toBe(key);
  });

  it("keeps only fresh, local runtime snapshots across partial polls and optimistic transitions", () => {
    const previous = recordWorkspace([], [api, db]);
    expect(previous).toHaveLength(2);
    expect(recordWorkspace(previous, [
      { ...api, pendingAction: "stop" }, { ...db, runtimeObservedAt: now - 1 },
      { ...api, id: "remote", serverId: "remote" }, { ...api, id: "unverified", serverId: undefined },
      { ...api, id: "untimed", runtimeObservedAt: undefined }, { ...api, id: "missing", runtime: undefined },
    ])).toBe(previous);
    const next = recordWorkspace(previous, [{ ...api, runtimeObservedAt: now + 10 }, db]);
    expect(next).toHaveLength(3);
    expect(next.at(-1)).toEqual({
      id: "api", ts: now + 10, health: "running", running: 2, total: 2,
      errors: null, memory: null, cpu: null, samples: 1,
    });
    const sixHours = 6 * 3_600_000;
    const retained = recordWorkspace(next, [{ ...api, runtimeObservedAt: now + sixHours }]);
    expect(retained.map((o) => o.ts)).toEqual([now + 10, now + sixHours]);
  });

  it.each([
    ["error", iso(1), iso(2), ["queued", "started", "failed"]],
    ["cancelled", null, iso(2), ["queued", "cancelled"]],
    ["canceled", null, iso(2), ["queued", "cancelled"]],
    ["running", iso(1), iso(2), ["queued", "started"]],
    ["done", iso(2), iso(1), ["queued", "started"]],
    ["done", iso(-2), iso(-1), ["queued"]],
    ["error", null, iso(-1), ["queued"]],
    ["done", "invalid", null, ["queued"]],
  ] as const)("preserves only supported, timed deployment events for %s (%s to %s)", (status, startedAt, finishedAt, marks) => {
    const deployment = { createdAt: iso(0), startedAt, finishedAt, status } as AppDeployment;
    expect(deploymentMarks([{ ...api, deployments: [deployment] }]).map((d) => d.mark)).toEqual(marks);
  });
});
