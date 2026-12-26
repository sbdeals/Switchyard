import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CommandPalette } from "../components/CommandPalette";
import { searchCommands, type PaletteScope } from "./command-palette";
import type { ComposeService, Database } from "./dokploy";

const api: ComposeService = {
  kind: "compose", id: "app", name: "API", appName: "api", status: "done",
  projectId: "p", projectName: "Store", environmentId: "prod", environmentName: "Production",
  dockerImage: null, env: null, createdAt: null, cpuLimit: null, memoryLimit: null, replicas: null,
  composeFile: null, composeType: null, domains: [], deployments: [],
  runtime: { health: "running", running: 1, total: 1 },
};
const db: Database = {
  ...api, kind: "database", id: "db", name: "Ledger", engine: "postgres", databaseName: null,
  databaseUser: null, databasePassword: null, externalPort: null, command: null,
};
const scope: PaletteScope = {
  projects: [
    { projectId: "p", name: "Store", environments: [{ environmentId: "prod", name: "Production" }] },
    { projectId: "p2", name: "Storefront", environments: [] },
  ],
  services: [api, db], favorites: new Set(["p2", "deleted"]), selected: api,
};

describe("workspace command palette", () => {
  it("pins live favorite projects, searches by abbreviation and supports multiple words in either order", () => {
    expect(searchCommands(scope, "")[0]).toMatchObject({ label: "Storefront", favorite: true });
    expect(searchCommands(scope, "store")[0].label).toBe("Storefront");
    expect(searchCommands(scope, "deleted")).toEqual([]);
    expect(searchCommands(scope, "agnt wrkb")[0].target).toEqual({ kind: "panel", panel: "agent" });
    expect(searchCommands(scope, "PROD Store")[0].target).toEqual({ kind: "project", projectId: "p", environmentId: "prod" });
    expect(searchCommands(scope, "api")[0]).toMatchObject({ detail: "Store / Production", status: { label: "Running" } });
  });

  it("matches service tabs even with no selection and never links to a missing tab", () => {
    for (const tab of ["overview", "deployments", "variables", "logs", "metrics", "settings"]) {
      expect(searchCommands({ ...scope, selected: null }, `${tab} api`)[0].target).toMatchObject({ kind: "service", tab, service: api });
    }
    expect(searchCommands(scope, "deployments Ledger")).toEqual([]);
    expect(searchCommands(scope, "ledger metrics")[0].target).toMatchObject({ kind: "service", tab: "metrics", service: db });
    expect(searchCommands({ ...scope, selected: db }, "metrics")[0].target).toMatchObject({ kind: "service", tab: "metrics", service: db });
  });

  it("routes to existing platform destinations and quick actions", () => {
    for (const [label, path] of Object.entries({ Services: "/", Workflows: "/workflows", Publisher: "/publisher", Ops: "/ops", Backups: "/backups", Stacks: "/stacks" })) {
      expect(searchCommands(scope, label)[0].target).toEqual({ kind: "platform", path });
    }
    expect(searchCommands(scope, "Wire Bus")[0].target).toEqual({ kind: "panel", panel: "wires" });
    expect(searchCommands(scope, "Replay")[0].target).toEqual({ kind: "view", view: "replay" });
    expect(searchCommands(scope, "Open Logs")[0].target).toMatchObject({ kind: "service", tab: "logs", service: api });
    expect(searchCommands({ ...scope, selected: null }, "Open Logs")[0].target).toEqual({ kind: "view", view: "logs" });
    expect(searchCommands(scope, "Activity")[0].target).toEqual({ kind: "panel", panel: "activity" });
    expect(searchCommands(scope, "theme")[0].target).toEqual({ kind: "theme" });
    expect(searchCommands(scope, "shortcuts")[0].target).toEqual({ kind: "shortcuts" });
  });

  it("only offers deploy and restart for an unambiguous service at rest", () => {
    expect(searchCommands(scope, "Deploy API")[0].target).toMatchObject({ kind: "lifecycle", action: "redeploy", service: api });
    expect(searchCommands(scope, "Restart")[0].target).toMatchObject({ kind: "lifecycle", action: "restart", service: api });
    for (const selected of [null, { ...api, pendingAction: "deploy" as const }]) {
      expect(searchCommands({ ...scope, selected }, "").some(item => item.target.kind === "lifecycle")).toBe(false);
    }
  });

  it("starts in a labeled modal with the active option announced through the search field", () => {
    const html = renderToStaticMarkup(createElement(CommandPalette, { ...scope, onClose() {}, onSelect() {} }));
    expect(html).toContain('role="dialog" aria-modal="true" aria-label="Command palette"');
    expect(html).toContain('role="combobox"');
    expect(html).toContain('role="listbox"');
    expect(html.match(/aria-selected="true"/g)).toHaveLength(1);
    expect(html).toContain(`id="${html.match(/aria-activedescendant="([^"]+)"/)?.[1]}"`);
    expect(html).toContain("Store / Production");
  });
});
