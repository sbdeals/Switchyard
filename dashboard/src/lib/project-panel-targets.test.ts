import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ProjectsPanel } from "@/components/ProjectsPanel";
import type { ProjectNode } from "./dokploy";
import type { ProjectTarget } from "./platform/commands";

vi.mock("@/lib/client-actions", () => ({}));
vi.mock("@/components/ProjectSettings", () => ({
  ProjectSettings: ({ projectId }: { projectId: string }) => "Settings for " + projectId,
}));
vi.mock("@/components/SharedVariablesPanel", () => ({
  SharedVariablesPanel: ({ project }: { project: ProjectNode }) => "Variables for " + project.name,
}));
vi.mock("@/components/EnvironmentCompare", () => ({
  EnvironmentCompare: ({ project }: { project: ProjectNode }) => "Compare " + project.name,
}));
vi.mock("@/components/DuplicateEnvironmentForm", () => ({
  DuplicateEnvironmentForm: ({ environmentName }: { environmentName: string }) => "Review copy of " + environmentName,
}));

const projects: ProjectNode[] = [
  { projectId: "a", name: "Shop", environments: [{ environmentId: "prod", name: "Production" }] },
  { projectId: "b", name: "Bookings", environments: [
    { environmentId: "test", name: "Trial" }, { environmentId: "live", name: "Live" },
  ] },
];

function launch(initialTarget: ProjectTarget) {
  return renderToStaticMarkup(createElement(ProjectsPanel, {
    open: true, projects, selectedProjectId: "a", services: [], onClose: vi.fn(), initialTarget,
  }));
}

describe("project commands", () => {
  it.each([
    ["variables", "Variables for Bookings"],
    ["compare", "Compare Bookings"],
    ["project-settings", "Settings for b"],
    ["duplicate-environment", "Review copy of Live"],
  ] as const)("opens %s on the requested project", (id, expected) => {
    const html = launch({ id, projectId: "b", environmentId: "live" });
    expect(html).toContain(expected);
    expect(html).not.toContain('aria-label="New project name"');
  });

  it.each([
    { id: "compare", projectId: "a" },
    { id: "variables", projectId: "deleted" },
    { id: "project-settings", projectId: "unknown" },
    { id: "duplicate-environment", projectId: "a", environmentId: "live" },
    { id: "duplicate-environment", projectId: "a" },
  ] as const)("falls back to Projects for an invalid target %j", (target) => {
    const html = launch(target);
    expect(html).toContain('aria-label="New project name"');
    expect(html).not.toContain("Review copy of");
  });
});
