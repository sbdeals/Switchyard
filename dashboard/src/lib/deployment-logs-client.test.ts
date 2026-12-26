import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DeploymentLogs } from "../components/service/DeploymentLogs";
import type { Service } from "./dokploy";

// Deliberately do not mock server-only or Dokploy: this client component's
// imports must never pull in the authorized, server-only diagnosis log reader.
describe("deployment logs client boundary", () => {
  it("renders the requested older deployment without importing server credentials", () => {
    const service = {
      id: "app", kind: "application",
      deployments: [
        { deploymentId: "newer", title: "Newer deployment", status: "done" },
        { deploymentId: "requested", title: "Requested deployment", status: "error" },
      ],
    } as Service;
    const html = renderToStaticMarkup(createElement(DeploymentLogs, {
      service, deploymentId: "requested", onRuntimeLogs: () => {},
    }));
    expect(html).toContain("Requested deployment");
    expect(html).not.toContain("Newer deployment");
    expect(html).toContain("Runtime logs");
    expect(html).toContain("Loading deployment logs");
    expect(html).toContain("Search build logs");
    expect(html).toContain("Copy visible");
    expect(html).toContain("Download visible");
    expect(html).not.toContain("Pause follow");
  });

  it("can render as a successful deployment tab without a runtime navigation callback", () => {
    const service = {
      id: "app", kind: "application",
      deployments: [{ deploymentId: "successful", title: "Successful deployment", status: "done" }],
    } as Service;
    const html = renderToStaticMarkup(createElement(DeploymentLogs, { service, deploymentId: "successful" }));
    expect(html).toContain("Successful deployment");
    expect(html).toContain("Build logs");
    expect(html).not.toContain("Runtime logs");
    expect(html).not.toContain("Pause follow");
  });

  it("shows follow controls for a deployment that is still building", () => {
    const service = {
      id: "app", kind: "application",
      deployments: [{ deploymentId: "building", title: "Building deployment", status: "running" }],
    } as Service;
    const html = renderToStaticMarkup(createElement(DeploymentLogs, { service, deploymentId: "building" }));
    expect(html).toContain("Pause follow");
    expect(html).toContain('aria-pressed="true"');
  });
});
