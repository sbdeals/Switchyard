import { describe, expect, it, vi } from "vitest";
import { destinations, healthPaths, primaryPaths } from "@/components/platform/destinations";
import { matchCommands } from "@/components/platform/CommandPalette";
import { AI_CATALOG } from "../ai-nodes/catalog";
import { definitions } from "../vertical-stacks/catalog";
import { getServiceTabs } from "../deeplink";
import type { ProjectNode, Service } from "../dokploy";
import { projectTargets, readTool, sections, serviceCommands, workspaceTools } from "./commands";

const projects: ProjectNode[] = [
  { projectId: "p1", name: "New", environments: [] },
  { projectId: "p2", name: "Blog", environments: [{ environmentId: "e1", name: "Live" }] },
  { projectId: "p3", name: "Store", environments: [
    { environmentId: "e2", name: "Live" }, { environmentId: "e3", name: "Test" },
  ] },
];

describe("navigation and command destinations", () => {
  it("covers all seven dashboard paths in six primary groups with a unique ID for each secondary jump", () => {
    expect(primaryPaths.length + 1).toBe(6);
    const pages = [...primaryPaths, ...healthPaths];
    expect(new Set(pages)).toEqual(new Set(Object.keys(destinations)));
    expect(new Set(sections.map(([path]) => path))).toEqual(new Set(pages.filter(page => page !== "/")));
    expect(new Set(sections.map(([, id]) => id)).size).toBe(sections.length);
    expect(healthPaths).toEqual(["/ops", "/backups"]);
  });

  it("jumps directly to each stack guide and AI preset without embedding configuration", () => {
    for (const stack of definitions) {
      expect(sections).toContainEqual(["/stacks", "setup-" + stack.id, stack.name, expect.any(String)]);
    }
    for (const item of AI_CATALOG) {
      expect(sections).toContainEqual(["/stacks", "ai-" + item.id, item.name, expect.stringContaining(item.hardware)]);
    }
    expect(JSON.stringify(sections)).not.toContain("DB_PASSWORD");
  });

  it.each([
    ["team access", "/publisher#project-sites"],
    ["pair a computer", "/devices#machines"],
    ["AI connections", "/devices#ai"],
    ["publish a website", "/publisher#publish"],
    ["DNS", "/publisher#domain-check"],
    ["Claude Code", "/workflows#workflow-agents"],
    ["run history", "/workflows#run-history"],
    ["data only", "/backups#backup-mode"],
    ["backup schedules", "/backups#schedules"],
  ])("keeps %s reachable from More tools", (query, target) => {
    const commands = sections.map(([path, id, label, hint]) => ({
      id: path + "#" + id, label, hint, group: destinations[path].label, run: vi.fn(),
    }));
    expect(matchCommands(commands, query)[0]?.id).toBe(target);
  });

  it("keeps every cross-page tool discoverable and ignores unrelated filters", () => {
    expect(new Set(workspaceTools.map(([id]) => id)).size).toBe(workspaceTools.length);
    for (const [id] of workspaceTools) {
      expect(readTool(new URLSearchParams({ q: "Store", status: "running", tool: id }))).toBe(id);
    }
    const list = workspaceTools.map(([id, label, hint]) => ({ id, label, hint, group: "Workspace", run: vi.fn() }));
    for (const [query, id] of [
      ["Shared Variables", "variables"], ["Compare environments", "compare"], ["Wire bus", "wires"],
      ["Flowprint", "flowprint"], ["Flow & Health", "flowprint"], ["Agent Workbench", "agent"],
      ["Compute Router", "router"], ["Replay", "replay"], ["Add AI Node", "ai"], ["MCP", "connect"],
      ["App catalog", "templates"], ["Blueprint", "blueprint"], ["New service", "deploy"],
    ]) expect(matchCommands(list, query)[0]?.id).toBe(id);
    expect(list.every(command => !command.run.mock.calls.length)).toBe(true);
  });

  it.each(["", "tool", "tool=tidy", "tool=undo", "tool=delete", "tool=__proto__", "tool=//example.com",
    "tool=agent&tool=wires", "tool=agent&service=app&tab=settings"])("rejects unsafe or ambiguous handoffs %s", raw => {
    expect(readTool(new URLSearchParams(raw))).toBeUndefined();
  });

  it("opens only applicable project destinations and never assumes an environment", () => {
    expect(projectTargets(projects, "compare")).toEqual([
      { name: "Store", target: { id: "compare", projectId: "p3" } },
    ]);
    expect(projectTargets(projects, "variables").map(entry => entry.name)).toEqual(["New", "Blog", "Store"]);
    expect(projectTargets([], "project-settings")).toEqual([]);
    expect(projectTargets(projects, "duplicate-environment").map(entry => entry.target.environmentId))
      .toEqual(["e1", "e2", "e3"]);
  });

  it("supports all service tabs by kind, including Postgres-only data and reviewed duplication", () => {
    const services = [
      { id: "web", name: "Storefront", kind: "application" },
      { id: "stack", name: "Billing", kind: "compose", hasPostgres: true },
      { id: "cache", name: "Cache", kind: "database", engine: "redis" },
      { id: "db", name: "Customer", kind: "database", engine: "postgres" },
    ] as Service[];
    const jump = vi.fn();
    const commands = serviceCommands(services, jump);
    expect(jump).not.toHaveBeenCalled();
    expect(new Set(commands.map(command => command.id)).size).toEqual(commands.length);
    for (const service of services) {
      const tabs = [...getServiceTabs(service), "duplicate"];
      const entries = commands.filter(item => item.id.startsWith("service:" + service.id + ":"));
      expect(entries.map(item => item.id.split(":")[2])).toEqual(tabs);
      entries.forEach((entry, index) => {
        entry.run();
        expect(jump).toHaveBeenLastCalledWith(service, tabs[index]);
      });
    }
    expect(matchCommands(commands, "Storefront domains")[0].id).toBe("service:web:domains");
    expect(matchCommands(commands, "Customer sql")[0].id).toBe("service:db:data");
    expect(matchCommands(commands, "Cache sql")).toEqual([]);
  });
});
