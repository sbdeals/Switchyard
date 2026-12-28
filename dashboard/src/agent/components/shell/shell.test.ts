import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { redirect } from "next/navigation";
import { beforeEach, describe, expect, it, vi } from "vitest";

const currentAccount = vi.hoisted(() => vi.fn());
const currentAssistant = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null));
const live = vi.hoisted(() => vi.fn());
const usePathname = vi.hoisted(() => vi.fn(() => "/agent/apps"));

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  usePathname,
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/agent/lib/dokploy", () => ({ currentAccount }));
vi.mock("@/agent/lib/assistant/current", () => ({ currentAssistant }));
vi.mock("./TellClock", () => ({ TellClock: () => createElement("i", null, "tells the clock") }));
vi.mock("./live", () => ({
  LiveProvider: ({ enabled, children }: { enabled: boolean; children: React.ReactNode }) => { live(enabled); return children; },
  useLive: () => {},
}));

import { appUrl } from "@/agent/lib/app-url";
import { changeSettings } from "@/agent/lib/core/settings";
import AppLayout from "@/app/agent/layout";

const page = createElement("main", null, "the page");
const render = async () => renderToStaticMarkup(await AppLayout({ children: page }));
const places = (html: string) => [...html.matchAll(/<a [^>]*href="(\/[^"]*)"/g)].map((match) => match[1]);

describe("the frame around every page", () => {
  beforeEach(() => vi.clearAllMocks());

  it("keeps the theme and local app port on the agent view", async () => {
    currentAccount.mockResolvedValue({ email: "member@example.test", name: "", role: "member" });
    vi.stubEnv("SWITCHYARD_APPS_PORT", "8088");
    try {
      const html = await render();
      const frame = html.match(/<div [^>]*id="agent-view"[^>]*>/)?.[0] ?? "";
      expect(frame).toContain('class="agent-theme"');
      const appsPort = frame.match(/data-apps-port="(\d+)"/)?.[1];
      expect(appsPort).toBe("8088");
      vi.stubGlobal("document", {
        getElementById: (id: string) => id === "agent-view" ? { dataset: { appsPort } } : null,
      });
      expect(appUrl({ host: "demo.localhost", https: false })).toBe("http://demo.localhost:8088");
      expect(appUrl({ host: "demo.localhost", https: true })).toBe("https://demo.localhost");
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("shows the owner every place, and lets them sign out", async () => {
    currentAccount.mockResolvedValue({ email: "owner@example.test", name: "", role: "owner" });
    const html = await render();
    expect(new Set(places(html))).toEqual(new Set(["/", "/agent", "/agent/apps", "/agent/activity", "/agent/brain", "/agent/kits", "/agent/settings"]));
    expect(html).toContain("Workspace");
    expect(html).toContain("Back to workspace");
    expect(html).toContain("Sign out");
    expect(html.match(/<main/g)).toHaveLength(1);
    expect(live).toHaveBeenLastCalledWith(true);
  });

  it.each(["/agent", "/agent/apps", "/agent/activity", "/agent/brain", "/agent/kits", "/agent/settings"])("marks only %s as current", async (path) => {
    currentAccount.mockResolvedValue({ email: "owner@example.test", name: "", role: "owner" });
    usePathname.mockReturnValueOnce(path);
    const active = (await render()).match(/<a [^>]*aria-current="page"[^>]*>/g) ?? [];
    expect(places(active.join(""))).toEqual([path]);
  });

  it.each([
    [{ waiting: 0, wrong: 0 }, null, null],
    [{ waiting: 1, wrong: 0 }, "1", "1 waiting for your OK"],
    [{ waiting: 0, wrong: 2 }, "2", "2 wrong"],
    [{ waiting: 1, wrong: 2 }, "3", "1 waiting for your OK, 2 wrong"],
    [{ waiting: 50, wrong: 50 }, "99+", "50 waiting for your OK, 50 wrong"],
  ])("puts a number on Activity for %o", async (info, number, words) => {
    currentAccount.mockResolvedValue({ email: "owner@example.test", name: "", role: "owner" });
    currentAssistant.mockResolvedValue({ on: true, name: "Friday", presence: "ready", note: "", ...info });
    const activity = /<a [^>]*href="\/agent\/activity"[^>]*>(.*?)<\/a>/.exec(await render())![1];
    expect(/aria-hidden="true"[^>]*>(\d+\+?)</.exec(activity)?.[1] ?? null).toBe(number);
    expect(/class="sr-only">([^<]*)</.exec(activity)?.[1] ?? null).toBe(words);
  });

  it("learns the owner's clock from the first page they open, whichever it is", async () => {
    const tells = async (role: string) => {
      currentAccount.mockResolvedValue({ email: "somebody@example.test", name: "", role });
      return (await render()).includes("tells the clock");
    };
    expect([await tells("owner"), await tells("admin"), await tells("member")]).toEqual([true, true, false]);
    // One that was only chosen for the nightly copies says nothing about the assistant and its tasks.
    changeSettings("backup", { timezone: "Asia/Tokyo" });
    expect(await tells("owner")).toBe(true);
    // A clock that somebody chose stays.
    changeSettings("assistant", { timezone: "Asia/Tokyo" });
    expect(await tells("owner")).toBe(false);
  });

  it("shows a member only the apps, without the owner's live events", async () => {
    currentAccount.mockResolvedValue({ email: "member@example.test", name: "", role: "member" });
    const html = await render();
    expect(places(html).filter((href) => href !== "/")).toEqual(["/agent/apps"]);
    expect(html).not.toContain(">Talk<");
    expect(html).toContain("Sign out");
    expect(live).toHaveBeenLastCalledWith(false);
  });

  it("still stands, with a way to sign out, when the engine underneath doesn't answer", async () => {
    currentAccount.mockRejectedValue(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
    const html = await render();
    expect(html).toContain("the page");
    expect(html).toContain("Sign out");
    expect(html).not.toContain("ECONNREFUSED");
  });

  it("sends an expired session to the sign-in page", async () => {
    let away: unknown;
    try { redirect("/login"); } catch (error) { away = error; }
    currentAccount.mockRejectedValue(away);
    await expect(render()).rejects.toBe(away);
  });
});
