import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkTeamPanel, TeamDialog, TeamList } from "./Team";

const projects = [{ projectId: "a", name: "Bakery" }];
const now = Date.UTC(2026, 9, 1);
const invite = { action: "invite", name: "Maya", role: "operator", projectId: "a", ttlHours: 1 } as const;
const member = {
  id: "ab325e07-b1a6-4615-b0aa-93ed93e6725a", name: "Maya", role: "operator" as const, projectId: "a",
  createdAt: now, expiresAt: now + 3_600_000,
};
const receipt = { id: member.id, expiresAt: member.expiresAt, token: "private-fixture" };
const issued = { type: "issued", invite, receipt } as const;
const revoke = { type: "revoke", member } as const;
function dialog(panel: ComponentProps<typeof TeamDialog>["panel"], choices = projects) {
  return renderToStaticMarkup(createElement(TeamDialog, {
    projects: choices, panel, busy: false, change: vi.fn(), perform: vi.fn(),
  }));
}
afterEach(() => vi.unstubAllGlobals());

describe("project access", () => {
  it("lists active people first and retains past grants and attributed history on demand", () => {
    const data = {
      now,
      members: [
        { ...member, id: "expired", name: "Lee", expiresAt: now },
        { ...member, id: "revoked", name: "Sam", revokedAt: now },
        member,
      ],
      audit: [{ actor: "team:" + member.id, action: "requested move", target: "a", at: now }],
    };
    const html = renderToStaticMarkup(createElement(TeamList, { projects, data, open: vi.fn() }));
    const [visible, past, history] = html.split("<details");
    expect(visible).toContain("Maya");
    expect(visible).toContain("Bakery");
    expect(visible).toContain("Operator");
    expect(visible).toContain(new Date(member.expiresAt).toISOString());
    expect(visible).toContain("Revoke access for Maya");
    expect(visible).not.toContain("Lee");
    expect(past).toContain("Expired");
    expect(past).toContain("Revoked");
    expect(past).not.toContain("<button");
    expect(history).toContain("Maya (ab325e07)");
    expect(history).toContain("requested move");
    expect(history).toContain("Bakery");
  });

  it("offers a project link without inviting when there is no project", () => {
    const html = renderToStaticMarkup(createElement(TeamList, {
      projects: [], data: { members: [], audit: [], now }, open: vi.fn(),
    }));
    expect(html).toContain('href="/?tool=projects"');
    expect(html).not.toContain(">Invite<");
  });

  it("defaults to Viewer for one day and requires a choice between same-name projects", () => {
    const html = dialog({ type: "invite" });
    expect(html).toContain('value="viewer" selected=""');
    expect(html).toContain('value="24" selected=""');
    expect(html).toContain('value="a" selected=""');
    expect(html).toContain("Review access");
    expect(html).not.toContain("Create access token");
    const multiple = dialog({ type: "invite" }, [...projects, { projectId: "b", name: "Bakery" }]);
    expect(multiple).toContain('value="" selected=""');
    expect(multiple).toContain("Bakery · a");
    expect(multiple).toContain("Bakery · b");
  });

  it("reviews one grant and shows the operator's pooled data deletion risk before issuing", () => {
    const html = dialog({ type: "review", invite });
    for (const text of ["Maya", "Bakery", "Operator", "Expires in 1 hour", "cancel pooled jobs",
      "move or resume", "read or change", "deletes its saved data", "teammate", "revoke", "only once",
      "Create access token"]) expect(html).toContain(text);
    const viewer = dialog({ type: "review", invite: { ...invite, role: "viewer" } });
    expect(viewer).toContain("AI replies stay with the requester");
    expect(viewer).not.toContain("cancel pooled jobs");
    expect(dialog(revoke)).toContain("Previously submitted jobs will continue");
  });

  it("masks the one-time value and keeps credentials out of client setup", () => {
    vi.stubGlobal("window", { location: { origin: "https://dashboard.test" } });
    const html = dialog(issued);
    expect(html).toContain("Copy project token");
    expect(html).toContain("Show project token");
    expect(html).toContain("SWITCHYARD_TEAM_TOKEN");
    expect(html).toContain("switchyard mcp team --url https://dashboard.test");
    expect(html).not.toContain(receipt.token);
  });

  it("discards the credential and stale confirmation when the original grant no longer matches", () => {
    for (const panel of [issued, revoke]) {
      expect(checkTeamPanel(panel, [member], now)).toBe(panel);
      expect(checkTeamPanel(panel, [member], member.expiresAt)).toEqual({ type: "changed" });
      expect(checkTeamPanel(panel, [], now)).toEqual({ type: "changed" });
      for (const change of [{ id: "replacement" }, { name: "Ian" }, { projectId: "b" },
        { expiresAt: member.expiresAt + 1 }, { role: "viewer" as const }, { revokedAt: now }]) {
        const next = checkTeamPanel(panel, [{ ...member, ...change }], now);
        expect(next).toEqual({ type: "changed" });
        expect(checkTeamPanel(next, [member], now)).toEqual({ type: "changed" });
      }
    }
  });
});
