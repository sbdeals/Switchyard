import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PendingChangesBanner } from "../components/service/PendingChangesBanner";
import type { ComposeService } from "./dokploy";

const actions = vi.hoisted(() => ({ application: vi.fn(), compose: vi.fn() }));
vi.mock("@/lib/client-actions", () => ({
  appLifecycleAction: actions.application,
  composeLifecycleAction: actions.compose,
}));

const service = {
  kind: "compose", id: "web", name: "Web", status: "done", deployments: [],
  pendingChanges: { count: 2, revision: "revision-1" },
} as unknown as ComposeService;

describe("pending changes banner", () => {
  beforeEach(() => vi.clearAllMocks());

  it("shows the durable count, explicit deploy and Later without starting a deployment", () => {
    const html = renderToStaticMarkup(createElement(PendingChangesBanner, { service }));
    expect(html).toContain('aria-label="Saved changes for Web"');
    expect(html).toContain('role="status"');
    expect(html).toContain("2 changes not deployed");
    expect(html).toContain("Deploy changes");
    expect(html).toContain("Later");
    expect(html).toContain("Check service status to confirm startup.");
    expect(html).not.toContain('disabled=""');
    for (const action of Object.values(actions)) expect(action).not.toHaveBeenCalled();
  });

  it("shows a storage warning without a count or deployment controls when tracking is unavailable", () => {
    const html = renderToStaticMarkup(createElement(PendingChangesBanner, {
      service: { ...service, pendingChanges: { unavailable: true } },
    }));
    expect(html).toContain("Pending changes unavailable");
    expect(html).toContain("Check dashboard data storage");
    expect(html).not.toContain("changes not deployed");
    expect(html).not.toContain("Deploy changes");
  });

  it("renders no banner once the server clears pending changes", () => {
    const html = renderToStaticMarkup(createElement(PendingChangesBanner, {
      service: { ...service, pendingChanges: undefined },
    }));
    expect(html).toBe("");
  });

  it("uses the singular label and compact controls on cards", () => {
    const html = renderToStaticMarkup(createElement(PendingChangesBanner, {
      service: { ...service, pendingChanges: { count: 1, revision: "revision-2" } }, compact: true,
    }));
    expect(html).toContain("1 change not deployed");
    expect(html).toContain("Deploy changes");
    expect(html).not.toContain("Changes remain pending");
    expect(html).toContain("nodrag nopan nokey");
  });

  it.each(["running", "queued"])("keeps changes visible but disables deployment during %s", (status) => {
    const html = renderToStaticMarkup(createElement(PendingChangesBanner, {
      service: {
        ...service,
        deployments: [{ deploymentId: "deploy-1", status, createdAt: "2026-01-01T00:00:00Z" }],
      },
    }));
    expect(html).toContain("2 changes not deployed");
    expect(html).toContain('disabled=""');
    expect(html).toContain(status === "queued" ? "Deployment queued…" : "Deploying…");
    expect(html).not.toContain("Deploy changes");
  });

  it("lets a stopped service retry after an old in-progress job has finished", () => {
    const html = renderToStaticMarkup(createElement(PendingChangesBanner, {
      service: {
        ...service, status: "running", runtime: { health: "not-running", running: 0, total: 0 },
        deployments: [
          { deploymentId: "new", status: "done", createdAt: "2026-01-02T00:00:00Z" },
          { deploymentId: "old", status: "running", createdAt: "2026-01-01T00:00:00Z" },
        ],
      },
    }));
    expect(html).toContain("Deploy changes");
    expect(html).not.toContain('disabled=""');
  });
});
