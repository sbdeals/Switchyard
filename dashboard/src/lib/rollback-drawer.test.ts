import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppDeployment, Application } from "./dokploy";
import { subscribeServiceLifecycle } from "./service-lifecycle";
import { offerWorkspaceRefresh } from "./workspace-refresh";

const ui = vi.hoisted(() => ({
  step: "idle",
  error: "",
  buttons: new Map<string, () => Promise<void> | void>(),
  fetch: vi.fn(),
}));

vi.mock("@/components/service/DeploymentLogs", () => ({ DeploymentLogs: () => null }));
vi.mock("@/components/service/DeploymentRuntimeLogs", () => ({ DeploymentRuntimeLogs: () => null }));
vi.mock("@/components/service/DeploymentNetworkLogs", () => ({ DeploymentNetworkLogs: () => null }));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (value: string) => {
    const key = value === "idle" ? "step" : "error";
    return [ui[key], (next: string) => { ui[key] = next; }];
  },
}));

vi.mock("react/jsx-dev-runtime", async (original) => {
  const runtime = await original<typeof import("react/jsx-dev-runtime")>();
  const jsxDEV: typeof runtime.jsxDEV = (type, props, ...rest) => {
    if (type === "button") {
      const button = props as { children: string | unknown[]; onClick: () => void };
      const label = Array.isArray(button.children) ? button.children.at(-1) : button.children;
      if (typeof label === "string") ui.buttons.set(label.trim(), button.onClick);
    }
    return runtime.jsxDEV(type, props, ...rest);
  };
  return { ...runtime, jsxDEV };
});

import { DeploymentDetailsContent } from "@/components/service/DeploymentDrawer";

const target: AppDeployment = {
  deploymentId: "old", status: "done", title: "Previous release", rollbackId: "private-registry-id",
  commit: { sha: "abcdef0", subject: null, branch: null, url: null },
  createdAt: "2026-07-12T10:00:00Z", startedAt: null, finishedAt: null, description: null,
};
const current = {
  ...target, deploymentId: "current", commit: { ...target.commit!, sha: "2222222" }, createdAt: "2026-07-12T11:00:00Z",
};
function render(deployment = target) {
  ui.buttons.clear();
  const service = {
    kind: "application", id: "service", status: "done", domains: [], deployments: deployment === current ? [target, current] : [deployment, current],
  } as unknown as Application;
  return renderToStaticMarkup(createElement(DeploymentDetailsContent, {
    service, deployment, build: { builder: null, runtimes: [] }, currentSwarm: null, now: null, isHydrated: true, logState: null,
  }));
}

beforeEach(() => {
  ui.step = "idle";
  ui.error = "";
  ui.fetch.mockReset();
  vi.stubGlobal("fetch", ui.fetch);
});
afterEach(() => vi.unstubAllGlobals());

describe("deployment detail rollback", () => {
  it("only enables a previous successful application with a snapshot", () => {
    expect(render()).toContain("Rollback");
    expect(render(current)).not.toContain("Rollback");
    expect(render({ ...target, status: "error" })).not.toContain("Rollback");
    expect(render({ ...target, rollbackId: null })).toContain("enable registry rollbacks");
    expect(ui.buttons.has("Rollback")).toBe(false);
  });

  it("compares both releases inline, allows cancellation and only submits after confirmation", async () => {
    const refresh = vi.fn(async () => true);
    const phases: string[] = [];
    const stop = subscribeServiceLifecycle((event) => phases.push(event.phase));
    const remove = offerWorkspaceRefresh(refresh);
    try {
      render();
      ui.buttons.get("Rollback")!();
      const review = render();
      expect(review).toContain("Current deployment");
      expect(review).toContain("2222222");
      expect(review).toContain("Rollback target");
      expect(review).toContain("abcdef0");
      ui.buttons.get("Cancel")!();
      expect(render()).not.toContain("Confirm rollback");
      expect(ui.fetch).not.toHaveBeenCalled();

      ui.buttons.get("Rollback")!();
      render();
      ui.fetch.mockResolvedValueOnce(Response.json({ ok: true, deploymentId: "old" }));
      await ui.buttons.get("Confirm rollback")!();
      expect(ui.fetch).toHaveBeenCalledExactlyOnceWith("/api/services/rollback", expect.objectContaining({
        method: "POST", body: JSON.stringify({ serviceId: "service", deploymentId: "old", currentDeploymentId: "current" }),
      }));
      expect(phases).toEqual(["start", "success"]);
      expect(refresh).toHaveBeenCalledOnce();
      expect(render()).toContain("Rollback requested");
    } finally {
      stop();
      remove();
    }
  });

  it("keeps a stale selection warning visible", async () => {
    ui.step = "review";
    ui.fetch.mockResolvedValueOnce(Response.json({ code: "changed", error: "Review the new release." }, { status: 409 }));
    render();
    await ui.buttons.get("Confirm rollback")!();
    expect(render()).toContain("Review the new release.");
    expect(ui.buttons.has("Cancel")).toBe(true);
  });
});
