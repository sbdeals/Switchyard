import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Application } from "./dokploy";

const useRouter = vi.hoisted(() => vi.fn(() => ({ refresh: vi.fn() })));
vi.mock("next/navigation", () => ({ useRouter }));
vi.mock("@/components/use-focus-trap", () => ({ useDialogFocus: () => () => {} }));
vi.mock("@/components/service/DeploymentLogs", () => ({ DeploymentLogs: ({ deploymentId }: { deploymentId: string }) => `Build output for ${deploymentId}` }));
vi.mock("@/components/service/DeploymentRuntimeLogs", () => ({ DeploymentRuntimeLogs: () => "Runtime output" }));
vi.mock("@/components/service/DeploymentNetworkLogs", () => ({ DeploymentNetworkLogs: () => "HTTP output" }));

import { DeploymentDrawer, DeploymentDetailsContent } from "../components/service/DeploymentDrawer";
import { formatLocalDeploymentTime } from "./deploy-stats";

const service = {
  kind: "application", id: "app", appName: "demo", name: "Demo", sourceType: "git", buildType: "railpack",
  dockerImage: "demo:current", replicas: 3, domains: [], serverId: null,
  deployments: [{ deploymentId: "selected", title: "Selected deployment", status: "done", createdAt: "2026-01-01T12:00:00Z", startedAt: "2026-01-01T12:00:01Z", finishedAt: "2026-01-01T12:01:01Z", commit: null, metadata: { image: "demo:historical", replicas: 1 } }],
} as unknown as Application;

describe("deployment drawer", () => {
  it("offers all four accessible tabs for a completed job", () => {
    const html = renderToStaticMarkup(createElement(DeploymentDrawer, { service, deploymentId: "selected", onClose: () => {} }));
    expect(html).toContain('role="dialog" aria-modal="true"');
    expect(html.match(/role="tab"/g)).toHaveLength(4);
    for (const label of ["Details", "Build Logs", "Deploy Logs", "Network (HTTP) Logs"]) expect(html).toContain(label);
    expect(html).toContain('aria-label="Close deployment"');
    expect(html).toContain('role="tabpanel"');
    expect(html).toContain("1m 0s");
    expect(html.indexOf("demo:historical")).toBeLessThan(html.indexOf("Current service configuration"));
    expect(html.indexOf("demo:latest")).toBeGreaterThan(html.indexOf("Current service configuration"));
  });

  it.each(["done", "error"])("opens exact %s build logs from a deployment link", (status) => {
    const scoped = { ...service, deployments: [{ ...service.deployments[0], status }] };
    const html = renderToStaticMarkup(createElement(DeploymentDrawer, { service: scoped, deploymentId: "selected", initialTab: 1, onClose: () => {} }));
    expect(html).toContain("Build output for selected");
    expect(html).not.toContain("Runtime output");
  });

  it("follows a running build with the workspace's data, without refreshing the page itself", () => {
    const at = (status: string) => renderToStaticMarkup(createElement(DeploymentDrawer, {
      service: { ...service, deployments: [{ ...service.deployments[0], status }] }, deploymentId: "selected", onClose: () => {},
    }));
    expect(at("running")).toContain(">In progress</dd>");
    expect(at("done")).toContain(">Completed</dd>");
    expect(useRouter).not.toHaveBeenCalled();
  });

  it("separates the recorded job and replica configuration from live runtime", () => {
    const html = renderToStaticMarkup(createElement(DeploymentDrawer, {
      service: { ...service, runtime: { health: "not-running", running: 0, total: 1 } },
      deploymentId: "selected", onClose: () => {},
    }));
    expect(html).toContain(">Completed</dd>");
    expect(html).toContain(">Runtime now</dt>");
    expect(html).toContain(">Not running (0/1)</dd>");
    expect(html).not.toMatch(/succeed|success|color-ok/i);
  });

  it("does not mount log readers for an unknown deployment", () => {
    const html = renderToStaticMarkup(createElement(DeploymentDrawer, { service, deploymentId: "foreign", initialTab: 1, onClose: () => {} }));
    expect(html).toContain("no longer available");
    expect(html).not.toContain("Build output for");
  });

  it("shows detected runtime, inferred trigger/image and current Swarm settings without unknown rows", () => {
    const selected = { ...service.deployments[0], title: "Manual deployment", metadata: undefined, finishedAt: null };
    const html = renderToStaticMarkup(createElement(DeploymentDetailsContent, {
      service, deployment: selected, build: { builder: "Nixpacks", runtimes: ["Node 24", "npm 9"] },
      currentSwarm: { replicas: 0, restartPolicy: "on-failure" }, now: null, isHydrated: true, logState: null,
    }));
    expect(html).toContain("Node 24, npm 9");
    expect(html).toMatch(/Manual/);
    expect(html).toContain("demo:latest");
    expect(html).toContain(">Image (inferred)</dt>");
    expect(html).toContain(">0</dd>");
    expect(html).toContain("on-failure");
    expect(html).toContain("current Docker Swarm service");
    expect(html).not.toContain("Not recorded");
    expect(html).not.toContain("Not available");
    for (const field of ["Author", "Region / server", "Finished", "Duration"]) expect(html).not.toContain(`>${field}</dt>`);
    expect(html).toContain(formatLocalDeploymentTime(selected.createdAt));
    expect(html).not.toContain("2026-01-01 12:00:00.000 UTC");
  });

  it("keeps initial timestamps stable until the viewer's locale is available", () => {
    const html = renderToStaticMarkup(createElement(DeploymentDetailsContent, {
      service, deployment: service.deployments[0], build: { builder: null, runtimes: [] },
      currentSwarm: null, now: null, isHydrated: false, logState: null,
    }));
    expect(html).toContain('<time dateTime="2026-01-01T12:00:00Z">…</time>');
    expect(html).not.toContain(">Detected runtime / versions</dt>");
    expect(html).not.toContain("UTC");
  });

  it("does not replace an unknown current Swarm setting with stale Dokploy values", () => {
    const html = renderToStaticMarkup(createElement(DeploymentDetailsContent, {
      service: { ...service, replicas: 5, restartPolicySwarm: { Condition: "any" } },
      deployment: { ...service.deployments[0], metadata: undefined }, build: { builder: null, runtimes: [] },
      currentSwarm: { replicas: null, restartPolicy: null }, now: null, isHydrated: true, logState: null,
    }));
    expect(html).not.toContain(">Replicas</dt>");
    expect(html).not.toContain(">Restart policy</dt>");
  });
});
