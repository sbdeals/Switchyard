import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ServiceConfigExport } from "../components/service/ConfigAsCodePanel";
import type { Database, ComposeService } from "./dokploy";

vi.mock("server-only", () => ({}));
vi.mock("./client-actions", () => ({}));

describe("service configuration exports", () => {
  it("offers only the database replica count even before page-prop redaction", () => {
    const service = {
      kind: "database", replicas: 1, command: "secret-command", env: "TOKEN=secret-env",
      databasePassword: "secret-password",
    } as Database;
    const html = renderToStaticMarkup(createElement(ServiceConfigExport, { service }));
    expect(html).toContain("numReplicas = 1");
    expect(html).not.toContain("secret-");
    for (const file of ["switchyard.json", "railway.json", "switchyard.toml", "railway.toml"]) expect(html).toContain(file);
  });

  it("projects Git watch paths and keeps raw stacks' settings free of empty controls", () => {
    const service = {
      kind: "compose", sourceType: "git", watchPaths: ["packages/**"], composeFile: "secret-yaml",
    } as ComposeService;
    const html = renderToStaticMarkup(createElement(ServiceConfigExport, { service }));
    expect(html).toContain("packages/**");
    expect(html).not.toContain("secret-yaml");
    expect(renderToStaticMarkup(createElement(ServiceConfigExport, { service: { ...service, sourceType: "raw" } }))).toBe("");
  });
});
