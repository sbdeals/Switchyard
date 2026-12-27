import { describe, expect, it, vi } from "vitest";
import type { Service } from "../dokploy";
import { captureObservation, recordingTargets } from "./capture";
import { runtimeObservation } from "./runtime";

vi.mock("server-only", () => ({}));

const ts = 1_800_000_000_000;
const service = {
  kind: "database", id: "orders", engine: "postgres", projectId: "shop", environmentId: "prod",
  appName: "orders-abc", serverId: null, status: "done", runtime: { health: "degraded", running: 1, total: 2, desired: 2 },
  name: "private-name", env: "TOKEN=private-secret", databasePassword: "private-password",
} as Service;
const sample = { ts, cpu: 151.7, memUsed: 375, memLimit: 1000, memPct: 37.5 };

describe("Replay recording identity", () => {
  it("keeps each local service bound to its project, environment, kind, ID and Docker name", () => {
    const app = { ...service, kind: "application", id: "api", appName: "api-123" } as Service;
    const stack = { ...service, kind: "compose", id: "shop", appName: "shop-123" } as Service;
    const targets = recordingTargets([service, app, stack]);
    expect(targets.get(service)).toEqual({
      id: "orders", kind: "postgres", projectId: "shop", environmentId: "prod", appName: "orders-abc",
    });
    expect(targets.get(app)?.kind).toBe("application");
    expect(targets.get(stack)?.kind).toBe("compose");
    expect(JSON.stringify([...targets.values()])).not.toContain("private-");
  });

  it.each([
    { serverId: undefined }, { serverId: "remote" }, { serverId: "" }, { appName: " " },
    { id: "" }, { projectId: "" }, { environmentId: "" }, { engine: undefined },
  ])("skips partial or nonlocal services (%j)", (fields) => {
    expect(recordingTargets([{ ...service, ...fields } as Service]).size).toBe(0);
  });

  it("skips ambiguous names across local projects and never reuses a local target on remote services", () => {
    const other = { ...service, id: "other", projectId: "other-project" };
    expect(recordingTargets([service, other]).size).toBe(0);
    expect(recordingTargets([service, { ...other, serverId: undefined }]).size).toBe(0);
    expect(recordingTargets([service, { ...other, serverId: "" }]).size).toBe(0);
    expect(recordingTargets([service, { ...other, id: service.id, appName: "different-app" }]).size).toBe(0);
    const remote = { ...other, serverId: "remote" };
    const targets = recordingTargets([remote, service]);
    expect(targets.has(remote)).toBe(false);
    expect(targets.has(service)).toBe(true);
  });
});

describe("Replay evidence projection", () => {
  it("records only runtime evidence and numeric measurements from the sampled task", () => {
    const lines = [
      { ts: ts - 20_000, text: "ERROR previous interval" },
      { ts: ts - 10_000, text: '{"level":"info","message":"error in private-message"}' },
      { ts: ts - 1, text: '{"level":50,"api_key":"private-key"}' },
      { ts, text: "[ERROR] private-content" },
      { ts: ts + 1, text: "ERROR future" },
    ];
    expect(captureObservation(service, ts, sample, lines, 20_000, 0)).toEqual({
      id: "orders", ts, health: "degraded", running: 1, total: 2, cpu: 151.7, memory: 37.5, errors: 2, samples: 1,
    });
  });

  it("does not attribute old lines to a restarted collector or trust message timestamps", () => {
    const old = { ts: ts - 60_001, text: JSON.stringify({ ts, level: "fatal" }) };
    expect(captureObservation(service, ts, sample, [old], 120_000, 0).errors).toBeNull();
    const future = Array.from({ length: 100 }, (_, i) => ({ ts: ts + 1 + i, text: "ERROR busy" }));
    expect(captureObservation(service, ts, sample, future, 20_000, 0).errors).toBeNull();
  });

  it("distinguishes no errors in an observed tail from missing logs or invalid stats", () => {
    expect(captureObservation(service, ts, { ...sample, cpu: NaN, memLimit: 0 }, null, 20_000, 0))
      .toMatchObject({ cpu: null, memory: null, errors: null });
    const info = { ts, text: "INFO ready" };
    expect(captureObservation(service, ts, { ...sample, cpu: -1, memPct: Infinity }, [info], 20_000, 0))
      .toMatchObject({ cpu: null, memory: null, errors: 0 });
  });

  it("omits late metrics and handles overlapping tick windows without replaying the same errors", () => {
    const late = { ...sample, ts: ts + 20_001 };
    const previous = { ts: ts - 1000, text: "ERROR" };
    expect(captureObservation(service, ts, late, [previous], 20_000, ts - 1000))
      .toMatchObject({ cpu: null, memory: null, errors: null });
  });

  it.each([
    { serverId: "remote" }, { serverId: undefined }, { appName: "" }, { runtime: undefined },
    { runtime: { health: "running" as const, running: NaN, total: 1 } },
    { runtime: { health: "running" as const, running: 1, total: Infinity } },
  ])(
    "never infers replica health from a successful deploy (%j)", (patch) => {
      expect(runtimeObservation({ ...service, ...patch }, ts)).toMatchObject({
        health: "unknown", running: null, total: null, cpu: null, memory: null, errors: null,
      });
    },
  );

  it("distinguishes intentional scale to zero from a missing task", () => {
    const runtime = { running: 0, total: 0, health: "not-running" as const };
    expect(runtimeObservation({ ...service, runtime, status: "idle" }, ts).health).toBe("idle");
    expect(runtimeObservation({ ...service, runtime: { ...runtime, desired: 1 }, status: "idle" }, ts).health).toBe("not-running");
    expect(runtimeObservation({ ...service, runtime }, ts).health).toBe("not-running");
    expect(runtimeObservation({ ...service, runtime: { ...runtime, desired: 0 } }, ts).health).toBe("scaled");
    expect(runtimeObservation({ ...service, runtime: { ...runtime, health: "running" } }, ts).health).toBe("not-running");
  });
});
