import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QuickDeployMenu, type DeployCommand } from "@/components/QuickDeployMenu";
import { KeyboardShortcuts } from "@/components/KeyboardShortcuts";
import { DeployNotifications } from "@/components/DeployNotifications";
import { ConnectAgent } from "@/components/ConnectAgent";
import { formatShortcutKeys, SHORTCUTS } from "./shortcuts";

const mutate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/client-actions", () => ({
  quickDeployDatabaseAction: mutate, quickDeployImageAction: mutate, quickDeployRepoAction: mutate,
  createComposeAction: mutate, quickDeployCuratedTemplateAction: mutate, quickDeployTemplateAction: mutate,
  quickDeployGithubAction: mutate,
}));

const prod = { name: "Production", environmentId: "prod" };
const preview = { name: "Preview", environmentId: "dev" };
const props = { projects: [{ name: "Studio", projectId: "studio", environments: [prod] }], onDeployed: mutate };

function launch(id: DeployCommand["id"], environments = [prod]) {
  return renderToStaticMarkup(createElement(QuickDeployMenu, {
    ...props, projects: [{ ...props.projects[0], environments }],
    command: { id, nonce: 1 }, simple: true, menuOpen: true,
  }));
}

describe("workspace creation commands", () => {
  afterEach(() => {
    expect(mutate).not.toHaveBeenCalled();
    vi.clearAllMocks();
  });

  it.each([
    ["templates", 'aria-label="Search app catalog"'],
    ["git", 'aria-label="Git repository URL"'],
    ["github", 'id="github-deploy-title"'],
    ["image", 'aria-label="Docker image"'],
    ["database", "PostgreSQL"],
    ["compose", "Create Compose stack"],
  ] as const)("opens only the %s setup dialog", (id, text) => {
    const html = launch(id);
    expect(html).toContain(text);
    expect(html.match(/role="dialog"/g)).toHaveLength(1);
    if (id !== "image") expect(html).not.toContain('aria-label="Docker image"');
    if (id !== "git") expect(html).not.toContain('aria-label="Git repository URL"');
  });

  it("requires destination selection before entering GitHub with multiple environments", () => {
    const html = launch("github", [prod, preview]);
    expect(html).toContain('aria-label="Target project and environment"');
    expect(html).toContain("Studio / Preview");
    expect(html).not.toContain('id="github-deploy-title"');
  });

  it.each(["templates", "git", "github", "image", "database", "compose"] as const)(
    "retains the missing-environment guard for %s", (id) => {
      const html = launch(id, []);
      expect(html).toContain("Add an environment in Projects");
      expect(html).not.toContain('id="github-deploy-title"');
      expect(html).toContain('disabled=""');
    },
  );

  it("keeps technical options accessible without showing every field in Simple", () => {
    const html = renderToStaticMarkup(createElement(QuickDeployMenu, {
      ...props, simple: true, menuOpen: true, onBlueprint: vi.fn(), onAddAi: vi.fn(),
    }));
    expect(html).toContain('aria-label="Add app (New service)"');
    for (const label of ["App catalog", "GitHub", "Git link", "Compose stack", "Blueprint", "Connect AI", "Docker image", "Add a database"]) {
      expect(html).toContain(label);
    }
    expect(html).not.toContain("<input");
    expect(html).not.toContain("PostgreSQL");
  });

  it("ignores unissued commands", () => {
    expect(renderToStaticMarkup(createElement(QuickDeployMenu, {
      ...props, command: { id: "database", nonce: 0 },
    }))).not.toContain('role="dialog"');
  });
});

describe("workspace utilities", () => {
  it("opens help and agent setup with their Simple toolbar buttons hidden", () => {
    for (const Component of [KeyboardShortcuts, ConnectAgent]) {
      const closed = renderToStaticMarkup(createElement(Component, { simple: true, launch: 0 }));
      expect(closed).toContain('hidden=""');
      expect(closed).not.toContain('role="dialog"');
      const open = renderToStaticMarkup(createElement(Component, { simple: true, launch: 1 }));
      expect(open).toContain('role="dialog" aria-modal="true"');
      expect(open).toContain(Component === KeyboardShortcuts ? "Open More tools" : "Only connect agents you trust");
    }
  });

  it("documents the platform-specific tools shortcut", () => {
    expect(formatShortcutKeys(SHORTCUTS.tools, "MacIntel")).toEqual(["⌘ + K"]);
    expect(formatShortcutKeys(SHORTCUTS.tools, "Linux")).toEqual(["Ctrl + K"]);
  });

  it("opens the notification panel with an accessible close action", () => {
    const html = renderToStaticMarkup(createElement(DeployNotifications, {
      launch: 1, services: [], projectId: null, storageKey: "test", onViewLogs: vi.fn(),
    }));
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('aria-label="Recent deploy activity"');
    expect(html).toContain('aria-label="Close deploy activity"');
  });
});
