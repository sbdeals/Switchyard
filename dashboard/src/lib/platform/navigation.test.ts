import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PlatformPage } from "@/components/platform/PlatformPage";
import { PlatformNav } from "@/components/platform/PlatformNav";
import { destinations } from "@/components/platform/destinations";

const auth = vi.hoisted(() => vi.fn());
vi.mock("./api", () => ({ platformActor: auth }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ cookie: "private" }) }));
vi.mock("next/navigation", () => ({ redirect: (url: string) => { throw new Error(url); } }));
vi.mock("../client-actions", () => ({ SessionExpiredBanner: () => "Session recovery" }));
vi.mock("@/components/LogoutButton", () => ({ LogoutButton: () => "Sign out" }));

beforeEach(() => auth.mockReset().mockResolvedValue({ role: "admin", scope: "account" }));

describe("platform navigation", () => {
  it.each(["/workflows", "/publisher", "/ops", "/backups", "/stacks"] as const)(
    "marks the active destination and keeps a main landmark on %s", async path => {
      const html = renderToStaticMarkup(await PlatformPage({ path, children: "Tool contents" }));
      expect(auth).toHaveBeenCalledWith(expect.any(Request), path === "/stacks" ? "catalog" : "manage");
      expect(html.match(/<main\b/g)).toHaveLength(1);
      expect(html.match(/<h1\b/g)).toHaveLength(1);
      expect(html).toContain('href="#platform-main"');
      expect(html).toContain('href="/?workspace=1"');
      expect(html).toContain('href="/agent/settings#view"');
      expect(html).toContain(destinations[path].title);
      expect(html).toContain("Session recovery");
      expect(html).toContain("Tool contents");
      expect(html.match(/aria-current="page"/g)).toHaveLength(1);
      expect(html).not.toContain("private");
    });

  it("links all five tools from Services without bypassing the unsaved work guard", () => {
    const nav = renderToStaticMarkup(createElement(PlatformNav, { path: "/" }));
    expect(nav).toContain('aria-label="Switchyard"');
    expect(nav).toContain('href="/agent/settings#view"');
    expect(nav).toContain(">View settings<");
    for (const path of Object.keys(destinations)) {
      expect(nav).toContain(`href="${path === "/" ? "/?workspace=1" : path}"`);
    }
    const workspace = readFileSync(new URL("../../components/Workspace.tsx", import.meta.url), "utf8");
    expect(workspace).toContain('<PlatformNav path="/" navigate={navigate} workspaceCommands={commands} />');
    const css = readFileSync(new URL("../../app/globals.css", import.meta.url), "utf8");
    expect(css).toContain(':is(button, input, select, textarea):disabled');
    expect(css).toContain('[tabindex="0"]):focus-visible');
    expect(css).not.toContain(".sy-platform :disabled");
  });

  it("permits directory reads only on the dedicated project sites page", async () => {
    auth.mockResolvedValueOnce({ role: "viewer", scope: "account" });
    const site = await PlatformPage({ path: "/publisher", siteDirectory: true, children: "Directory contents" });
    expect(auth).toHaveBeenLastCalledWith(expect.any(Request), "site-directory");
    const html = renderToStaticMarkup(site);
    expect(html).toContain("Directory contents");
    expect(html).toContain('href="/agent/settings#view"');
    await PlatformPage({ path: "/workflows", siteDirectory: true, children: null });
    expect(auth).toHaveBeenLastCalledWith(expect.any(Request), "manage");
  });

  it("waits for the workspace guard and uses a full navigation so draft unload guards run", () => {
    const assign = vi.fn();
    const navigate = vi.fn();
    vi.stubGlobal("window", { location: { assign } });
    try {
      const nav = PlatformNav({ path: "/", navigate });
      const event = { preventDefault: vi.fn() };
      nav.props.children[1].props.onNavigate(event);
      expect(event.preventDefault).toHaveBeenCalledOnce();
      expect(assign).not.toHaveBeenCalled();
      navigate.mock.calls[0][0]();
      expect(assign).toHaveBeenCalledWith("/workflows");
      const tool = PlatformNav({ path: "/workflows" });
      tool.props.children[0].props.onNavigate(event);
      expect(assign).toHaveBeenLastCalledWith("/?workspace=1");
      const compact = tool.props.children.find((child: React.ReactElement) => child.type === "select");
      compact.props.onChange({ target: { value: "/" } });
      expect(assign).toHaveBeenNthCalledWith(3, "/?workspace=1");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("withholds the tool on role loss and returns to its own page after sign-in", async () => {
    auth.mockResolvedValueOnce(new Response(null, { status: 403 }));
    const denied = renderToStaticMarkup(await PlatformPage({ path: "/ops", children: "Private report" }));
    expect(denied).toContain('role="alert"');
    expect(denied).not.toContain("Private report");
    auth.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(PlatformPage({ path: "/ops", children: null })).rejects.toThrow("/api/session/expired?next=%2Fops");
  });
});
