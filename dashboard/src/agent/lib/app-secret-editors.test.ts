import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppBuildTab, AppDeployTab, AppOverviewTab, DeploymentsTab } from "../components/service/AppTabs";
import { DirtyGuardProvider } from "../components/DirtyGuard";
import { loadServiceCommandsAction, loadServiceWebhookAction } from "@/agent/lib/client-actions";
import type { Application } from "./dokploy";

vi.mock("@/agent/lib/client-actions", () => ({
  loadServiceCommandsAction: vi.fn(),
  loadServiceWebhookAction: vi.fn(),
  appLifecycleAction: vi.fn(),
}));
vi.mock("@/agent/app/deploy-trigger-actions", () => ({}));
// #129: DeploymentHistory refreshes running deploys through the app router.
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("server-only", () => ({}));
vi.mock("@/agent/lib/docker", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/agent/lib/docker")>()), listVolumeDiskUsage: vi.fn(async () => null) }));
// AppTabs -> AppDeployControls imports the server-only deploy options action.
vi.mock("@/agent/app/deploy-actions", () => ({ deployOptionsAction: vi.fn() }));
// AppTabs -> ComposeExportDialog imports the server-only compose export action.
vi.mock("@/agent/app/compose-export-actions", () => ({ loadComposeExportAction: vi.fn() }));

const app: Application = {
  kind: "application",
  id: "app-id",
  name: "test-app",
  appName: "test-app",
  status: "idle",
  projectId: "project-id",
  projectName: "Test project",
  environmentId: "environment-id",
  environmentName: "test",
  dockerImage: null,
  env: null,
  createdAt: null,
  cpuLimit: null,
  memoryLimit: null,
  replicas: null,
  sourceType: "git",
  buildType: "nixpacks",
  description: null,
  repository: "https://example.com/repo.git",
  dockerfile: null,
  dockerContextPath: null,
  dockerBuildStage: null,
  command: "TOKEN=sentinel-command node app.js",
  registryUrl: null,
  domains: [],
  redirects: [],
  ports: [],
  security: [],
  deployments: [],
  cpuReservation: null,
  memoryReservation: null,
  healthCheckSwarm: { Test: ["CMD-SHELL", "curl -H 'Authorization: sentinel-health' http://localhost"] },
  restartPolicySwarm: null,
  autoDeploy: false,
  triggerType: null,
  branch: "main",
  buildPath: null,
  gitUrl: "https://example.com/repo.git",
  watchPaths: [],
  webhookUrl: "https://example.com/deploy/sentinel-webhook",
  hasWebhook: true,
};

beforeEach(() => vi.clearAllMocks());

describe("application secret editors", () => {
  it("renders a masked webhook with explicit reveal and copy controls without loading it", () => {
    const html = renderToStaticMarkup(createElement(DirtyGuardProvider, null,
      createElement(DeploymentsTab, { app }),
    ));

    expect(html).toContain("••••••••••••••••");
    expect(html).toContain('aria-label="Reveal deploy webhook"');
    expect(html).toContain('aria-label="Copy deploy webhook"');
    expect(html).not.toContain("sentinel-webhook");
    expect(loadServiceWebhookAction).not.toHaveBeenCalled();
  });

  it("uses only hasWebhook to show webhook availability", () => {
    const html = renderToStaticMarkup(createElement(DirtyGuardProvider, null,
      createElement(DeploymentsTab, { app: { ...app, hasWebhook: false } }),
    ));

    expect(html).toContain("There is none yet. Deploy the app once");
    expect(html).not.toContain("Reveal deploy webhook");
    expect(html).not.toContain("sentinel-webhook");
    expect(loadServiceWebhookAction).not.toHaveBeenCalled();
  });

  it.each([
    ["Build", AppBuildTab, "Custom run command"],
    ["Deploy", AppDeployTab, "Test command"],
  ] as const)("keeps the %s command editor unmounted until its secret request resolves", (_, tab, field) => {
    const html = renderToStaticMarkup(createElement(DirtyGuardProvider, null,
      createElement(tab, { app }),
    ));

    expect(html).toContain('aria-label="Loading service commands"');
    expect(html).not.toContain("sentinel-command");
    expect(html).not.toContain("sentinel-health");
    expect(html).not.toContain(field);
    expect(loadServiceCommandsAction).not.toHaveBeenCalled();
  });
});

describe("application builder labels", () => {
  it.each([AppBuildTab, AppOverviewTab])("shows why the default branch fell back to main", (tab) => {
    const html = renderToStaticMarkup(createElement(DirtyGuardProvider, null,
      createElement(tab, { app: {
        ...app,
        builderSelection: { mode: "auto", buildType: "nixpacks", status: "absent", defaultBranchError: "HEAD has no branch symref" },
      } }),
    ));
    expect(html).toContain("Default branch resolution failed: HEAD has no branch symref; using main.");
  });

  it.each([
    ["git", null, "relative to the repo root"], ["git", "/", "relative to the repo root"], ["git", "/services/api", "relative to services/api"],
    ["drop", null, "relative to the uploaded folder"], ["drop", "/services/api", "relative to services/api"],
  ] as const)("says where the Dockerfile path starts for a %s source with the build path %s", (sourceType, buildPath, hint) => {
    const html = renderToStaticMarkup(createElement(DirtyGuardProvider, null,
      createElement(AppBuildTab, { app: { ...app, sourceType, buildType: "dockerfile", buildPath } }),
    ));
    expect(html).toContain(hint);
  });

  it.each([AppBuildTab, AppOverviewTab])("shows automatic Dockerfile provenance", (tab) => {
    const html = renderToStaticMarkup(createElement(DirtyGuardProvider, null,
      createElement(tab, { app: {
        ...app, buildType: "dockerfile",
        builderSelection: { mode: "auto", buildType: "dockerfile", status: "found" },
      } }),
    ));
    expect(html).toContain("Builder");
    expect(html).toContain("Dockerfile (auto-detected)");
  });

  it("names no builder for an app from a finished image: nobody builds it", () => {
    const html = renderToStaticMarkup(createElement(DirtyGuardProvider, null,
      createElement(AppOverviewTab, { app: { ...app, sourceType: "docker", dockerImage: "nginx:alpine", buildType: "nixpacks" } }),
    ));
    expect(html).toContain("nginx:alpine");
    expect(html).toContain("Docker image");
    expect(html).not.toContain("Builder");
  });

  it("shows detection failures and lets the current automatic builder become an explicit choice", () => {
    const html = renderToStaticMarkup(createElement(DirtyGuardProvider, null,
      createElement(AppBuildTab, { app: {
        ...app,
        builderSelection: { mode: "auto", buildType: "nixpacks", status: "failed", reason: "Repository request timed out" },
      } }),
    ));
    expect(html).toContain("Builder: Nixpacks (auto) - Dockerfile detection failed: Repository request timed out");
    const keepButton = html.match(/<button[^>]*>Keep this builder<\/button>/)?.[0];
    expect(keepButton).toBeDefined();
    expect(keepButton).not.toContain('disabled=""');
  });

  it.each([AppBuildTab, AppOverviewTab])("shows an explicit choice without offering to pin it again", (tab) => {
    const html = renderToStaticMarkup(createElement(DirtyGuardProvider, null,
      createElement(tab, { app: {
        ...app, builderSelection: { mode: "chosen", buildType: "nixpacks" },
      } }),
    ));
    expect(html).toContain("Nixpacks (chosen)");
    expect(html).not.toContain("Keep this builder");
  });
});
