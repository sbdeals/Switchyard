import { AI_CATALOG, PRESET_KINDS } from "../ai-nodes/catalog";
import { stackNames } from "../vertical-stacks/names";
import { getServiceTabs, type TabId } from "@/lib/deeplink";
import type { Service, ProjectNode } from "@/lib/dokploy";
import type { Command } from "@/components/platform/CommandPalette";
import type { PlatformPath } from "@/components/platform/destinations";

export const workspaceTools = [
  ["deploy", "Add an app or database", "New service · choose a source"],
  ["ai", "Connect Local AI", "Add AI Node · choose a model or provider"],
  ["blueprint", "Blueprint", "Describe or import an app and preview its setup"],
  ["templates", "App catalog", "Launch from a template"],
  ["projects", "Projects & environments", "Create or manage a project"],
  ["variables", "Shared Variables", "Reuse settings across a project"],
  ["compare", "Compare Environments", "See what differs between two environments"],
  ["project-settings", "Project settings", "Rename or delete a project or environment"],
  ["duplicate-environment", "Duplicate environment", "Review a copy before creating it"],
  ["activity", "Activity", "See recent deployments across projects"],
  ["agent", "Agent Workbench", "Inspect services, drivers, context and approvals"],
  ["connect", "Connect AI agent", "Set up an MCP client"],
  ["wires", "Wire Bus", "Inspect connections, delivery traces and dead-letter queue"],
  ["router", "Compute Router", "Preview privacy policy, worker slots and budget"],
  ["replay", "Replay", "Review a timeline of changes, map and brief"],
  ["logs", "Project logs", "Read service events together"],
  ["canvas", "Canvas", "See how apps and databases connect"],
  ["grid", "Grid", "Browse service cards"],
  ["flowprint", "Flowprint · Flow & Health", "Inspect paths, dependencies and connection issues"],
  ["fit", "Fit canvas", "Show every node"],
  ["canvas-create", "Create on canvas", "Open the creation menu at the center"],
  ["github", "Deploy from GitHub", "Choose a connected repository"],
  ["git", "Deploy from Git URL", "Use a public repository"],
  ["image", "Deploy a Docker image", "Run an existing container image"],
  ["compose", "Create a Compose stack", "Review the destination first"],
  ["database", "Add a database", "PostgreSQL, MySQL, MariaDB, MongoDB or Redis"],
  ["notifications", "Deployment notifications", "See updates and open logs"],
  ["search", "Search services", "Find an app or filter by status"],
  ["guide", "Getting started", "Pick a goal and launch in three steps"],
  ["shortcuts", "Keyboard shortcuts", "Open the shortcut list"],
] as const;

export type WorkspaceTool = (typeof workspaceTools)[number][0];

// Only non-mutating navigation is addressable by URL. Even reversible layout
// edits (tidy and undo) require an explicit command inside the workspace.
export function readTool(query: URLSearchParams): WorkspaceTool | undefined {
  if (query.has("service") || query.getAll("tool").length !== 1) return;
  const requested = query.get("tool");
  return workspaceTools.find(([id]) => id === requested)?.[0];
}

export const sections = [
  ["/workflows", "workflow-editor", "Automation editor", "Workflow trigger and flow canvas"],
  ["/workflows", "simulator", "Test an automation", "Simulator, dry run and live run"],
  ["/workflows", "run-history", "Run history", "Past workflow results"],
  ["/workflows", "workflow-agents", "Workflow agents", "Connect Claude Code, Codex or a saved AI provider"],
  ["/publisher", "project-sites", "Project sites", "Open dashboards and review visibility and team access"],
  ["/publisher", "publish", "Publish a website", "Advanced settings for an existing app"],
  ["/publisher", "releases", "Website releases", "Review published versions"],
  ["/publisher", "domains", "Website domains", "Domain settings"],
  ["/publisher", "domain-check", "Check a domain", "DNS and HTTPS"],
  ["/publisher", "preview", "Preview a site", "Open the current release with a temporary link"],
  ["/publisher", "uptime", "Website uptime", "Check availability"],
  ["/ops", "health", "Health checks", "Review urgent issues and playbooks"],
  ["/ops", "actions", "Action history", "Review recent repairs"],
  ["/ops", "goals", "Service goals", "Budgets and alerts"],
  ["/ops", "digest", "Health report", "Digest"],
  ["/backups", "backup-mode", "Backup mode", "Choose Everything or Data only"],
  ["/backups", "schedules", "Backup schedules", "Plan regular backups"],
  ["/backups", "verify", "Verify a restore", "Check recovery for a point in time"],
  ["/backups", "rotations", "Key rotation", "Replace a signing key"],
  ["/backups", "audit", "Backup audit log", "Check the history of changes"],
  ["/devices", "machines", "Pair a computer", "Devices, health, failover and shared compute"],
  ["/devices", "ai", "AI connections", "Discover local models and choose defaults"],
  ["/devices", "work", "Send work", "Run a container or send an AI request"],
  ["/devices", "members", "Invite a teammate", "Project permissions and audit history"],
  ["/stacks", "ai-catalog", "Local AI catalog", "Models, memory, privacy, voice and computer use"],
  ...Object.entries(stackNames).map(([id, name]) =>
    ["/stacks", "setup-" + id, name, "Stack setup · guide and Compose preview"] as const),
  ...AI_CATALOG.map(item =>
    ["/stacks", "ai-" + item.id, item.name, PRESET_KINDS[item.kind] + " · " + item.hardware] as const),
] as const satisfies ReadonlyArray<readonly [PlatformPath, string, string, string]>;

const tabLabels: Record<TabId, string> = {
  overview: "Overview", connect: "Connect", variables: "Variables", data: "Data",
  deploy: "Deploy", build: "Build", domains: "Networking", deployments: "Deploys",
  schedules: "Schedules", editor: "Compose editor", volumes: "Volumes & mounts",
  metrics: "Metrics", logs: "Logs", console: "Console", backups: "Backups", settings: "Settings",
};

const tabAliases: Partial<Record<TabId, string>> = {
  overview: "start stop restart redeploy notes status pending changes",
  connect: "database credentials connection string", variables: "environment secrets dotenv",
  data: "postgres sql query", deploy: "triggers deployment source", build: "builder dockerfile",
  domains: "ports https domain", deployments: "history runtime network logs",
  settings: "delete danger resources CPU memory limits", console: "shell terminal",
};

export type ProjectTool = "variables" | "compare" | "project-settings" | "duplicate-environment";
export type ProjectTarget = { id: ProjectTool; projectId: string; environmentId?: string };

export function projectTargets(projects: ProjectNode[], id: ProjectTool) {
  return projects.flatMap<{ name: string; target: ProjectTarget }>(({ name, projectId, environments }) => {
    if (id === "compare" && environments.length < 2) return [];
    if (id === "duplicate-environment") return environments.map(({ name: env, environmentId }) => ({
      name: name + " / " + env, target: { id, projectId, environmentId },
    }));
    return [{ name, target: { id, projectId } }];
  });
}

export function serviceCommands(services: Service[], open: (service: Service, tab: TabId | "duplicate") => void): Command[] {
  return services.flatMap((service) => {
    const entries: (TabId | "duplicate")[] = [...getServiceTabs(service), "duplicate"];
    return entries.map((tab) => ({
      id: "service:" + service.id + ":" + tab,
      label: service.name + " · " + (tab === "duplicate" ? "Duplicate service" : tabLabels[tab]),
      group: "Services",
      hint: [service.projectName, service.environmentName].filter(Boolean).join(" / "),
      keywords: tab === "duplicate" ? "copy" : tab + " " + (tabAliases[tab] ?? ""),
      run: () => open(service, tab),
    }));
  });
}
