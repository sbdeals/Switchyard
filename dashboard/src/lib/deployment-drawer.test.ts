import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Application } from "./dokploy";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/components/use-focus-trap", () => ({ useDialogFocus: () => () => {} }));
vi.mock("@/components/service/DeploymentLogs", () => ({ DeploymentLogs: ({ deploymentId }: { deploymentId: string }) => `Build output for ${deploymentId}` }));
vi.mock("@/components/service/DeploymentRuntimeLogs", () => ({ DeploymentRuntimeLogs: () => "Runtime output" }));
vi.mock("@/components/service/DeploymentNetworkLogs", () => ({ DeploymentNetworkLogs: () => "HTTP output" }));

import { DeploymentDrawer } from "../components/service/DeploymentDrawer";

const service = {
  kind: "application", id: "app", name: "Demo", sourceType: "git", buildType: "railpack",
  dockerImage: "demo:current", replicas: 3, domains: [], serverId: null,
  deployments: [{ deploymentId: "selected", title: "Selected deployment", status: "done", createdAt: "2026-01-01T12:00:00Z", startedAt: "2026-01-01T12:00:01Z", finishedAt: "2026-01-01T12:01:01Z", commit: null, metadata: { image: "demo:historical", replicas: 1 } }],
} as unknown as Application;

describe("deployment drawer", () => {
  it("offers all four accessible tabs for a successful deployment", () => {
    const html = renderToStaticMarkup(createElement(DeploymentDrawer, { service, deploymentId: "selected", onClose: () => {} }));
    expect(html).toContain('role="dialog" aria-modal="true"');
    expect(html.match(/role="tab"/g)).toHaveLength(4);
    for (const label of ["Details", "Build Logs", "Deploy Logs", "Network (HTTP) Logs"]) expect(html).toContain(label);
    expect(html).toContain('aria-label="Close deployment"');
    expect(html).toContain('role="tabpanel"');
    expect(html).toContain("1m 0s");
    expect(html.indexOf("demo:historical")).toBeLessThan(html.indexOf("Current service configuration"));
    expect(html.indexOf("demo:current")).toBeGreaterThan(html.indexOf("Current service configuration"));
  });

  it.each(["done", "error"])("opens exact %s build logs from a deployment link", (status) => {
    const scoped = { ...service, deployments: [{ ...service.deployments[0], status }] };
    const html = renderToStaticMarkup(createElement(DeploymentDrawer, { service: scoped, deploymentId: "selected", initialTab: 1, onClose: () => {} }));
    expect(html).toContain("Build output for selected");
    expect(html).not.toContain("Runtime output");
  });

  it("does not mount log readers for an unknown deployment", () => {
    const html = renderToStaticMarkup(createElement(DeploymentDrawer, { service, deploymentId: "foreign", initialTab: 1, onClose: () => {} }));
    expect(html).toContain("no longer available");
    expect(html).not.toContain("Build output for");
  });
});
