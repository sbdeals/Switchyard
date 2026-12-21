import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DeploymentNetworkLogs, NetworkLogSetup } from "../components/service/DeploymentNetworkLogs";
import type { Service } from "./dokploy";

describe("deployment HTTP log controls", () => {
  it("keeps server file access outside the client boundary and labels filters", () => {
    const html = renderToStaticMarkup(createElement(DeploymentNetworkLogs, { service: { id: "app" } as Service, deploymentId: "selected" }));
    expect(html).toContain("Loading HTTP request logs");
    expect(html).toContain('aria-label="Search HTTP request logs"');
    expect(html).toContain('aria-label="HTTP status class"');
    expect(html).toContain("previous deployment");
  });

  it("makes configuration an explicit operator opt-in with no mutation button", () => {
    const html = renderToStaticMarkup(createElement(NetworkLogSetup));
    expect(html).toContain("host operator opt-in");
    expect(html).toContain("read-only");
    expect(html).toContain("SWITCHYARD_NETWORK_LOGS=1");
    expect(html).toContain("does not change host configuration");
    expect(html).not.toContain("<button");
  });
});
