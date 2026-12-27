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

  it("explains automatic host setup and a dedicated read-only mount without a mutation button", () => {
    const html = renderToStaticMarkup(createElement(NetworkLogSetup));
    expect(html).toContain("host operator setup");
    expect(html).toContain("<code>switchyard up --http-logs</code>"); // Plain `up` leaves them off once they are saved as off.
    expect(html).toContain("--no-http-logs");
    expect(html).toContain("switchyard status");
    expect(html).toContain("read-only");
    expect(html).toContain("SWITCHYARD_NETWORK_LOGS=1");
    expect(html).toContain("SWITCHYARD_NETWORK_LOGS_PATH=/var/log/switchyard-traefik-access/access.log");
    expect(html).toContain("/etc/dokploy/traefik/dynamic/switchyard-access");
    expect(html).not.toContain("<code>/etc/dokploy/traefik/dynamic</code>");
    expect(html).toContain("Keep the parent directory containing certificate keys out of this mount");
    expect(html).toContain("does not change host configuration");
    expect(html).not.toContain("<button");
  });
});
