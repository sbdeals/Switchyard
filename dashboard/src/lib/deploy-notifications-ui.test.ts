import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DeployNotifications } from "@/components/DeployNotifications";
import type { DeploymentEvent } from "./deploy-notifications";
import type { Service, ServiceRuntime } from "./dokploy";

const events = vi.hoisted(() => [] as DeploymentEvent[]);
vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    // Seed both browser history and pending toasts before server rendering.
    useState: (initial: unknown) => react.useState(Array.isArray(initial) ? events : initial),
  };
});

function render(runtime?: ServiceRuntime) {
  const service = { id: "app", kind: "application", projectId: "project", name: "API", runtime } as Service;
  return renderToStaticMarkup(createElement(DeployNotifications, {
    services: [service], projectId: "project", storageKey: "test", onViewLogs: vi.fn(), launch: 1,
  }));
}

describe("deployment notifications", () => {
  it("keeps both the activity panel and toast accurate as runtime evidence changes", () => {
    events.push({
      id: "event", serviceId: "app", projectId: "project", serviceKind: "application",
      deploymentId: "deploy", serviceName: "API", status: "done", durationMs: 5000,
      finishedAt: "2026-01-01T12:00:00Z", read: false,
    });
    const running = render({ health: "running", running: 1, total: 1 });
    expect(running.match(/Runtime now · Running \(1\/1\)/g)).toHaveLength(2);
    const stopped = render({ health: "not-running", running: 0, total: 1 });
    expect(stopped.match(/Completed · 5s/g)).toHaveLength(2);
    expect(stopped.match(/Runtime now · Not running \(0\/1\)/g)).toHaveLength(2);
    expect(stopped).toContain('aria-label="API deployment Completed. Runtime now Not running (0/1)"');
    expect(stopped).not.toMatch(/success|succeed|color-ok|check-circle/i);
    const unavailable = render();
    expect(unavailable.match(/Runtime now · Unavailable/g)).toHaveLength(2);
    expect(unavailable).not.toMatch(/success|succeed|color-ok|check-circle/i);
  });
});
