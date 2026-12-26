import { destinations, type PlatformPath } from "@/components/platform/destinations";
import { getServiceTabs, type TabId } from "./deeplink";
import type { ProjectNode, Service } from "./dokploy";
import { previewLabel } from "./environment-preview";
import { isServiceTransitioning, resolveServiceDisplay } from "./service-meta";

export type CommandTarget =
  | { kind: "project"; projectId: string; environmentId?: string }
  | { kind: "service"; service: Service; tab: TabId }
  | { kind: "lifecycle"; service: Service; action: "redeploy" | "restart" }
  | { kind: "platform"; path: PlatformPath }
  | { kind: "panel"; panel: "agent" | "activity" | "wires" | "projects" }
  | { kind: "view"; view: "logs" | "replay" }
  | { kind: "shortcuts" };

export type PaletteCommand = {
  label: string;
  detail: string;
  target: CommandTarget | { kind: "theme" };
  favorite?: boolean;
  status?: { color: string; label: string };
};

export type PaletteScope = {
  projects: ProjectNode[];
  services: Service[];
  favorites: ReadonlySet<string>;
  selected: Service | null;
};

const tabs = {
  overview: "Overview", deployments: "Deployments", variables: "Variables",
  logs: "Logs", metrics: "Metrics", settings: "Settings",
} as const satisfies Partial<Record<TabId, string>>;

/** Rank word matches before abbreviations, then favor tighter subsequences. */
function matchScore(term: string, text: string): number {
  if (text === term) return 100;
  if (text.startsWith(term)) return 85;
  if (text.includes(term)) return 70;
  let offset = 0;
  let gaps = 0;
  for (const letter of term) {
    const next = text.indexOf(letter, offset);
    if (next === -1) return -1;
    if (offset > 0) gaps += next - offset;
    offset = next + letter.length;
  }
  return Math.max(1, 30 - gaps);
}

/** Build from the latest authenticated workspace. Only display fields are searchable. */
export function searchCommands({ projects, services, favorites, selected }: PaletteScope, query: string): PaletteCommand[] {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const results: { command: PaletteCommand; score: number }[] = [];
  function add(command: PaletteCommand) {
    const name = command.label.toLowerCase();
    const detail = command.detail.toLowerCase();
    let score = command.favorite ? 20 : 0;
    if (command.target.kind === "service" && command.target.service.id === selected?.id) score += 5;
    for (const term of terms) {
      // Match a name or its context independently so a term cannot jump
      // between unrelated fields (e.g. Deployments + Production).
      const match = Math.max(matchScore(term, name), matchScore(term, detail) * 0.6);
      if (match < 0) return;
      score += match;
    }
    results.push({ command, score });
  }

  if (selected && !isServiceTransitioning(selected.status, selected.runtime, selected)) {
    const detail = `${selected.projectName} / ${selected.environmentName} · Confirm…`;
    add({ label: `Deploy ${selected.name}`, detail, target: { kind: "lifecycle", action: "redeploy", service: selected } });
    add({ label: `Restart ${selected.name}`, detail, target: { kind: "lifecycle", action: "restart", service: selected } });
  }
  add({
    label: "Open Logs",
    detail: selected ? `${selected.name} · ${selected.environmentName}` : "Project logs",
    target: selected ? { kind: "service", service: selected, tab: "logs" } : { kind: "view", view: "logs" },
  });
  add({ label: "Open Activity", detail: "Recent deployments", target: { kind: "panel", panel: "activity" } });
  add({ label: "Toggle Theme", detail: "Light / dark", target: { kind: "theme" } });
  add({ label: "Keyboard Shortcuts", detail: "Help", target: { kind: "shortcuts" } });
  add({ label: "Projects & environments", detail: "Manage", target: { kind: "panel", panel: "projects" } });
  add({ label: "Replay", detail: "Workspace", target: { kind: "view", view: "replay" } });
  add({ label: "Agent Workbench", detail: "Workspace", target: { kind: "panel", panel: "agent" } });
  add({ label: "Wire Bus", detail: "Privacy router", target: { kind: "panel", panel: "wires" } });
  for (const path of Object.keys(destinations) as PlatformPath[]) {
    add({ label: path === "/ops" ? "Ops · Health" : destinations[path].label, detail: "Platform", target: { kind: "platform", path } });
  }

  for (const { projectId, name, environments } of projects) {
    add({ label: name, detail: "Project", favorite: favorites.has(projectId), target: { kind: "project", projectId } });
    for (const env of environments) {
      add({
        label: env.name,
        detail: [name, "Environment", previewLabel(env.preview), env.preview?.label].filter(Boolean).join(" · "),
        target: { kind: "project", projectId, environmentId: env.environmentId },
      });
    }
  }
  for (const service of services) {
    const location = `${service.projectName} / ${service.environmentName}`;
    add({
      label: service.name, detail: location, status: resolveServiceDisplay(service.status, service.runtime, service),
      target: { kind: "service", service, tab: "overview" },
    });
    // Keep other services' tabs discoverable without filling the initial list.
    if (!terms.length && selected?.id !== service.id) continue;
    const available = getServiceTabs(service);
    for (const tab of Object.keys(tabs) as (keyof typeof tabs)[]) {
      if (!available.includes(tab)) continue;
      add({ label: tabs[tab], detail: `${service.name} · ${location}`, target: { kind: "service", service, tab } });
    }
  }
  return results.sort((a, b) => b.score - a.score).map(({ command }) => command);
}
