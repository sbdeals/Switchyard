import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AppDeployment, ServiceRuntime } from "./dokploy";
import type { ServiceLifecycleAction } from "./service-lifecycle";
import { StatusBadge } from "../components/StatusBadge";
import {
  isServiceTransitioning,
  resolveLastDeployLabel,
  resolveServiceAction,
  resolveServiceDisplay,
  resolveServiceState,
} from "./service-meta";

const deployment = (status: string, createdAt = "2026-11-29T12:00:00Z"): AppDeployment => ({
  deploymentId: `${status}-${createdAt}`,
  status,
  createdAt,
  title: "Deploy",
  description: null,
  startedAt: createdAt,
  finishedAt: status === "done" ? createdAt : null,
  commit: null,
  rollbackId: null,
});
const running: ServiceRuntime = { health: "running", running: 1, total: 1, desired: 1 };
const stopped: ServiceRuntime = { health: "not-running", running: 0, total: 0, desired: 0 };
const empty: ServiceRuntime = { health: "not-running", running: 0, total: 0 };

describe("shared service status", () => {
  it("reconciles a finished deployment while applicationStatus still says running", () => {
    const service = { deployments: [deployment("done")] };
    expect(resolveServiceState("running", running, service)).toBe("running");
    expect(resolveServiceDisplay("running", running, service).label).toBe("Running");
    expect(resolveLastDeployLabel("running", service)).toBe("Succeeded");
    expect(resolveServiceAction("running", running, service)).toBe("stop");
    expect(isServiceTransitioning("running", running, service)).toBe(false);
  });

  it("uses newest deployment timestamps, not response array order", () => {
    const service = { deployments: [deployment("running", "2026-11-28T12:00:00Z"), deployment("done")] };
    expect(resolveServiceState("running", running, service)).toBe("running");
    expect(resolveLastDeployLabel("running", service)).toBe("Succeeded");
  });

  it.each(["running", "queued"])("keeps latest %s transitional even with healthy old replicas", (status) => {
    const service = { deployments: [deployment(status)] };
    expect(isServiceTransitioning("done", running, service)).toBe(true);
    expect(resolveServiceAction("done", running, service)).toBeNull();
    expect(resolveServiceDisplay("done", running, service).label).toBe(status === "queued" ? "Queued" : "Deploying...");
    expect(resolveLastDeployLabel("done", service)).toBe(status === "queued" ? "Queued" : "In progress");
  });

  it("shows a successful deployment with 0/0 Swarm replicas as stopped and offers Start", () => {
    const service = { deployments: [deployment("done")] };
    expect(resolveServiceState("done", stopped, service)).toBe("stopped");
    expect(resolveServiceDisplay("running", stopped, service).label).toBe("Stopped");
    expect(resolveServiceAction("done", stopped, service)).toBe("start");
    expect(resolveLastDeployLabel("done", service)).toBe("Succeeded");
  });

  it("distinguishes missing containers from a service that has never deployed", () => {
    expect(resolveServiceState("idle", empty, { deployments: [] })).toBe("idle");
    expect(resolveServiceDisplay("idle", empty, { deployments: [] }).label).toBe("Idle");
    expect(resolveServiceAction("idle", empty, { deployments: [] })).toBe("deploy");
    expect(resolveLastDeployLabel("idle", { deployments: [] })).toBe("Never deployed");
    const live = { deployments: [deployment("done")] };
    expect(resolveServiceState("done", empty, live)).toBe("not-running");
    expect(resolveServiceDisplay("done", empty, live)).toMatchObject({ label: "Not running", attention: true, detail: "containers are gone" });
    // Stopping a stack removes its containers and sets the status to idle.
    expect(resolveServiceDisplay("idle", empty, live).label).toBe("Stopped");
    // No existing Swarm service or container: Start cannot create one.
    expect(resolveServiceAction("done", empty, { deployments: [deployment("done")] })).toBe("deploy");
  });

  it("says that the deployment failed when no container exists after it", () => {
    // Databases have no list of deployments.
    for (const service of [undefined, { deployments: [deployment("error")] }]) {
      expect(resolveServiceDisplay("error", empty, service)).toMatchObject({ label: "Not running", attention: true, detail: "deployment failed" });
    }
  });

  it("does not call a stopped database never deployed", () => {
    expect(resolveLastDeployLabel("idle", { runtime: stopped })).toBeNull();
    expect(resolveLastDeployLabel("idle", { runtime: empty })).toBe("Never deployed");
    expect(resolveLastDeployLabel("done", { runtime: running })).toBe("Succeeded");
    expect(resolveLastDeployLabel("idle", { runtime: stopped, deployments: [] })).toBe("Never deployed");
  });

  it("does not call desired replicas with no healthy tasks intentionally stopped", () => {
    const runtime: ServiceRuntime = { health: "not-running", running: 0, total: 2, desired: 2 };
    expect(resolveServiceState("done", runtime)).toBe("not-running");
    expect(resolveServiceDisplay("done", runtime)).toMatchObject({ label: "Not running", detail: "0/2 containers running" });
  });

  it("offers to stop an app that Docker starts again and again: starting it once more would change nothing", () => {
    const service = { deployments: [deployment("done")] };
    const crashing: ServiceRuntime[] = [{ health: "not-running", running: 0, total: 1, desired: 1 }, { health: "not-running", running: 0, total: 1, restarting: true }];
    for (const runtime of crashing) {
      expect(resolveServiceState("done", runtime, service)).toBe("not-running");
      expect(resolveServiceAction("done", runtime, service)).toBe("stop");
    }
    // This one has ended for good.
    expect(resolveServiceAction("done", { health: "not-running", running: 0, total: 1 }, service)).toBe("start");
  });

  it("shows an app that waits for its health check as starting, and leaves its buttons usable", () => {
    const runtime: ServiceRuntime = { health: "checking", running: 0, total: 1, desired: 1 };
    const service = { deployments: [deployment("done")] };
    const display = resolveServiceDisplay("done", runtime, service);
    expect(display).toMatchObject({ label: "Starting...", detail: "checking its health", pulse: true, attention: true });
    expect(display.color).toBe(resolveServiceDisplay("done", running, { ...service, pendingAction: "start" }).color);
    expect(resolveServiceAction("done", runtime, service)).toBe("stop");
    expect(isServiceTransitioning("done", runtime, service)).toBe(false);
    // A running deployment and the stopped state say more.
    expect(resolveServiceDisplay("done", runtime, { deployments: [deployment("running")] }).label).toBe("Deploying...");
    expect(resolveServiceDisplay("done", { ...runtime, total: 0, desired: 0 }, service).label).toBe("Stopped");
  });

  it("keeps runtime truth after failed deploys and stale idle status", () => {
    expect(resolveServiceState("error", running, { deployments: [deployment("error")] })).toBe("running");
    expect(resolveLastDeployLabel("done", { deployments: [deployment("error")] })).toBe("Failed");
    expect(resolveServiceState("idle", running)).toBe("running");
    expect(resolveServiceState("done", { health: "degraded", running: 1, total: 2, desired: 2 })).toBe("degraded");
  });

  it("falls back to lifecycle status when runtime and history are unavailable", () => {
    expect(resolveServiceState("running")).toBe("deploying");
    expect(resolveServiceState("done")).toBe("running");
    expect(resolveServiceState("error")).toBe("error");
    expect(resolveServiceState("idle")).toBe("idle");
  });

  it("says that the live status is unknown when only the last deployment is known, such as on another server", () => {
    const service = { deployments: [deployment("done")] };
    const display = resolveServiceDisplay("done", undefined, service);
    expect(display).toMatchObject({ label: "Deployed", detail: "live status unknown", attention: true });
    expect(display.color).not.toBe(resolveServiceDisplay("done", running, service).color);
    const html = renderToStaticMarkup(createElement(StatusBadge, { status: "done", service }));
    expect(html).toContain("Deployed");
    expect(html).toContain("live status unknown");
    // It counts as running for everything else: Stop stays available.
    expect(resolveServiceAction("done", undefined, service)).toBe("stop");
  });

  it("respects Stop without runtime instead of treating an older successful deploy as Running", () => {
    const service = { deployments: [deployment("done")] };
    expect(resolveServiceState("idle", undefined, service)).toBe("stopped");
    expect(resolveServiceDisplay("idle", undefined, service).label).toBe("Stopped");
    expect(resolveServiceAction("idle", undefined, service)).toBe("start");
    expect(resolveLastDeployLabel("idle", service)).toBe("Succeeded");
    expect(resolveServiceState("running", undefined, service)).toBe("running");
    expect(resolveServiceState("idle", undefined, { deployments: [] })).toBe("idle");
  });

  it.each<[ServiceLifecycleAction, string]>([
    ["deploy", "Deploying..."], ["redeploy", "Deploying..."],
    ["stop", "Stopping..."], ["start", "Starting..."],
    ["restart", "Restarting..."], ["rollback", "Rolling back..."], ["delete", "Deleting..."],
  ])("shows optimistic %s consistently and disables conflicting lifecycle controls", (pendingAction, label) => {
    const service = { pendingAction, deployments: [deployment("done")] };
    const display = resolveServiceDisplay("done", running, service);
    expect(display).toMatchObject({ label, pulse: true, attention: true });
    expect(resolveServiceAction("done", running, service)).toBeNull();
    expect(isServiceTransitioning("done", running, service)).toBe(true);
    const html = renderToStaticMarkup(createElement(StatusBadge, { status: "done", runtime: running, service }));
    expect(html).toContain(label);
  });
});
