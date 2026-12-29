import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { plannedAccess, type SiteAccess, type SiteProject } from "@/lib/site-publisher/directory";
import { ProjectSites } from "./ProjectSites";

const project: SiteProject = {
  id: "one", name: "Customer tools", sites: [
    { id: "1", name: "Sales portal", url: "https://sales.example.org/", access: { visibility: "public", teams: [] } },
    { id: "2", name: "Operations", url: "http://ops.local/", access: { visibility: "restricted", teams: ["operations", "backend"] } },
    { id: "3", name: "Admin portal", url: "https://admin.example.org/", access: { visibility: "private", teams: [] } },
  ],
};
const other: SiteProject = { id: "two", name: "Other project", sites: [] };

function render(selected: SiteProject, canManage = true) {
  return renderToStaticMarkup(createElement(ProjectSites, {
    directory: { canManage, projects: [project, other] }, project: selected,
    select: vi.fn(), save: vi.fn(), refresh: vi.fn(), pending: false,
  }));
}

describe("project sites", () => {
  it("lists the selected project's sites and their visibility with direct safe Open links", () => {
    const html = render(project);
    for (const label of ["Project", "Customer tools", "Other project", "Public", "Private", "Role-restricted",
      "Operations", "Backend", "Sales", "Admin / C-Suite", "Save access plan"]) expect(html).toContain(label);
    for (const { name, url } of project.sites) {
      expect(html).toContain(name);
      expect(html).toContain(`href="${url}"`);
    }
    expect(html.match(/target="_blank" rel="noopener noreferrer"/g)).toHaveLength(3);
    expect(html).toContain('href="/?workspace=1">Manage deployments in Workspace');
    expect(html).not.toContain("Publish your site");
    expect(html).not.toContain("?tool=deploy");
  });

  it("provides a Workspace recovery path for a project without domains", () => {
    const html = render(other);
    expect(html).toContain("No sites here yet");
    expect(html).toContain('href="/?workspace=1">Open Workspace');
    expect(html).not.toContain("Sales portal");
  });

  it("distinguishes a planned restriction from configured sign-in and links admins to the correct application", () => {
    const site = { ...project.sites[2], application: { id: "admin-portal", basicAuth: false } };
    const selected = { ...project, sites: [site] };
    const html = render(selected);
    expect(html).toContain("Private");
    expect(html).toContain("no Basic auth users");
    expect(html).toContain('href="/?service=admin-portal&amp;tab=settings"');
    expect(render(selected, false)).not.toContain("tab=settings");
  });

  it("keeps delegation read-only for ordinary members and explains where enforcement belongs", () => {
    const html = render(project, false);
    expect(html).toContain("Read-only");
    expect(html).toContain("sign-in on each website");
    expect(html).not.toContain("Save access plan");
    expect(html.match(/type="checkbox"[^>]*disabled/g)).toHaveLength(9);
    expect(html.match(/Full access/g)).toHaveLength(3);
  });

  it.each(["javascript:alert(1)", "//evil.test", "https://alice:secret@evil.test", "file:///tmp/page",
    "https://shop.example.org/?token=private"])("does not render unsafe URLs from a malformed response", url => {
    const html = render({ ...project, sites: [{ ...project.sites[0], url }] });
    expect(html).not.toContain('target="_blank"');
    expect(html).not.toContain(url);
  });

  it("always grants full access to Admin / C-Suite, including on private sites", () => {
    const access: SiteAccess[] = project.sites.map(site => site.access);
    expect(access.map(entry => plannedAccess(entry, "admin"))).toEqual([true, true, true]);
    expect(access.map(entry => plannedAccess(entry, "operations"))).toEqual([true, true, false]);
    expect(access.map(entry => plannedAccess(entry, "backend"))).toEqual([true, true, false]);
    expect(access.map(entry => plannedAccess(entry, "sales"))).toEqual([true, false, false]);
  });
});
