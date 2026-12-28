import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const report = vi.hoisted(() => vi.fn<(about: { title: string; event: string; text: string }) => Promise<string | null>>(async () => "talk_1"));
vi.mock("../assistant/engine", () => ({ report }));
const dokploy = vi.hoisted(() => ({ away: false }));
vi.mock("../gateway/workspace", () => ({
  systemWorkspace: async () => {
    if (dokploy.away) throw new TypeError("fetch failed");
    return { services: [{ kind: "application", id: "app_shop", name: "shop", appName: "shop-x1", env: "DOOR_CODE=48151623", domains: [] }] };
  },
}));

const before = vi.hoisted(() => ({ version: true, signedIn: false }));
vi.mock("../dokploy", async (original) => ({ ...(await original<object>()), withSystemSession: async (work: () => Promise<unknown>) => { before.signedIn = true; try { return await work(); } finally { before.signedIn = false; } } }));
vi.mock("../gateway/tools/change", () => ({
  whatCameBefore: async () => {
    if (!before.signedIn) throw new Error("Dokploy: UNAUTHORIZED");
    if (!before.version) throw new Refusal("shop has no earlier version.");
    return { earlier: 1 };
  },
}));

import { createConversation, deleteConversation } from "../assistant/conversations";
import { listActivity, recordActivity } from "../core/activity";
import { run } from "../core/db";
import { Refusal } from "../core/route";
import { changeSettings } from "../core/settings";
import { quotedLog } from "../gateway/redact";
import { closeIncident, ignoreIncident, listIncidents, notOver, openIncident } from "./incidents";
import { watch, type WatchedApp } from "./memory";

const shop = { kind: "application", id: "app_shop", name: "shop" } as const;
const crash = { kind: "crash", fingerprint: "crash:app_shop", title: "“shop” keeps stopping", detail: "It started 4 times in 5 minutes.", target: shop } as const;

beforeEach(() => {
  run("DELETE FROM incidents");
  run("DELETE FROM activity");
  dokploy.away = false;
  report.mockClear();
  changeSettings("assistant", { watch: true, projects: "all" });
});

describe("problems", () => {
  it("are said once, however often they are seen", async () => {
    const first = await openIncident(crash);
    const again = await openIncident({ ...crash, detail: "It started 9 times in 5 minutes." });
    expect(again).toMatchObject({ id: first.id, detail: "It started 9 times in 5 minutes.", target: shop });
    expect(listIncidents({ open: true })).toHaveLength(1);
    expect(listActivity()).toHaveLength(1);
  });

  it("go to the assistant with what was seen, once", async () => {
    const incident = await openIncident({ ...crash, evidence: "Error: no DATABASE_URL" });
    expect(incident).toMatchObject({ state: "looking", conversationId: "talk_1" });
    expect(report).toHaveBeenCalledOnce();
    expect(report.mock.calls[0][0].text).toContain("Error: no DATABASE_URL");
    await openIncident({ ...crash, evidence: "Error: no DATABASE_URL" });
    expect(report).toHaveBeenCalledOnce();
  });

  it("go to the assistant without the passwords that are in them, whoever saw them", async () => {
    await openIncident({ ...crash, detail: "Docker says: no program called --code=48151623.", evidence: `The copy of shop failed: 48151623\n${quotedLog("the last lines of shop", "door code is 48151623\nfirst password: Sl_xsaTr4AXluaK5")}` });
    const { text } = report.mock.calls[0][0];
    expect(text).toContain("no program called --code=***.");
    expect(text).toContain("The copy of shop failed: ***");
    expect(text).toContain("door code is ***\nfirst password: ***");
    expect(text).not.toMatch(/48151623|Sl_xsa/);
  });

  it("go to the assistant without what was seen, when nobody can say which passwords are in it", async () => {
    dokploy.away = true;
    await openIncident({ ...crash, evidence: "Error: 48151623" });
    const { text } = report.mock.calls[0][0];
    expect(text).toMatch(/^Something is wrong: “shop” keeps stopping\. Dokploy, the program that runs the apps, doesn't answer right now/);
    expect(text).toContain("Find out why with your tools");
    expect(text).not.toContain("48151623");
  });

  it("go to the assistant with the new version that came before them, when the old one can come back", async () => {
    const online = (minutesAgo: number) => watch().apps.set("app_shop", { changedAt: 0, service: { id: "app_shop", name: "shop", deployments: [{ status: "done", createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString() }] } } as unknown as WatchedApp);
    const letter = async () => { run("DELETE FROM incidents"); report.mockClear(); await openIncident({ ...crash, evidence: "x" }); return report.mock.calls[0][0].text; };
    try {
      online(2);
      expect(await letter()).toMatch(/A new version of "shop" went online on .+, shortly before this began\. The version before it is still here\. If the new one could be the reason, call roll_back now/);
      online(600);
      expect(await letter()).toMatch(/ [AP]M, before this began\./);
      online(25 * 60);
      expect(await letter()).not.toContain("roll_back");
      online(2);
      before.version = false;
      expect(await letter()).not.toContain("roll_back");
      before.version = true;
      // The one before is the one that was wrong.
      recordActivity({ actor: { kind: "assistant", name: "Friday" }, action: "assistant.roll_back", target: shop, title: "Took shop back", result: "done" });
      expect(await letter()).toMatch(/Find out why with your tools and say it in two or three plain sentences/);
      // Repaired after that, and wrong again.
      online(-1);
      expect(await letter()).toContain("call roll_back now");
    } finally { watch().apps.delete("app_shop"); before.version = true; }
  });

  it("don't lead to a conversation that was deleted", async () => {
    const { id } = createConversation();
    report.mockResolvedValueOnce(id);
    await openIncident({ ...crash, evidence: "x" });
    expect(listIncidents()[0].conversationId).toBe(id);
    deleteConversation(id);
    expect(listIncidents()[0]).toMatchObject({ state: "looking", conversationId: null });
  });

  it("stay with the owner when the assistant may not look, or can't", async () => {
    changeSettings("assistant", { watch: false });
    expect(await openIncident({ ...crash, evidence: "x" })).toMatchObject({ state: "open", conversationId: null });
    expect(report).not.toHaveBeenCalled();
    changeSettings("assistant", { watch: true });
    report.mockRejectedValueOnce(new Error("asleep"));
    expect(await openIncident({ ...crash, fingerprint: "crash:other", evidence: "x" })).toMatchObject({ state: "open" });
  });

  it("stay with the owner when they are about a project that the assistant may not see, or could name one", async () => {
    watch().apps.set(shop.id, { service: { projectId: "p_shop" } } as WatchedApp);
    changeSettings("assistant", { projects: ["p_home"] });
    expect(await openIncident({ ...crash, evidence: "a line of its log" })).toMatchObject({ state: "open", conversationId: null });
    expect(await openIncident({ kind: "disk", fingerprint: "disk", title: "The disk is almost full", detail: "", evidence: "shop: 40 GB" })).toMatchObject({ state: "open" });
    expect(report).not.toHaveBeenCalled();
    changeSettings("assistant", { projects: ["p_shop"] });
    await openIncident({ ...crash, fingerprint: "page:app_shop", evidence: "a line of its log" });
    expect(report).toHaveBeenCalledOnce();
  });

  it("can come back after they were over", async () => {
    await openIncident(crash);
    closeIncident(crash.fingerprint);
    expect(listIncidents({ open: true })).toEqual([]);
    expect(listIncidents()[0]).toMatchObject({ state: "fixed", closedAt: expect.any(Number) });
    closeIncident(crash.fingerprint);
    await openIncident(crash);
    expect(listIncidents()).toHaveLength(2);
  });

  it("are all in the list while they last, and only the latest of those that are over", async () => {
    for (let i = 0; i < 60; i++) await openIncident({ ...crash, fingerprint: `crash:${i}`, title: `app ${i} keeps stopping` });
    ignoreIncident(listIncidents().at(-1)!.id);
    expect(listIncidents({ open: true })).toHaveLength(59);
    expect(listIncidents()).toHaveLength(60);
    for (let i = 5; i < 60; i++) closeIncident(`crash:${i}`);
    const list = listIncidents();
    expect(list.map(({ closedAt }) => closedAt === null)).toEqual([...Array(5).fill(true), ...Array(50).fill(false)]);
    expect(list[5].title).toBe("app 59 keeps stopping");
  });

  it("can be ignored until they are over", async () => {
    const { id } = await openIncident(crash);
    ignoreIncident(id);
    await openIncident({ ...crash, detail: "Still." });
    expect(listIncidents({ open: true })).toEqual([]);
    closeIncident(crash.fingerprint);
    await openIncident(crash);
    expect(listIncidents({ open: true })).toHaveLength(1);
  });

  it("are known until they are over, also the ignored ones", async () => {
    const { id } = await openIncident(crash);
    ignoreIncident(id);
    await openIncident({ kind: "disk", fingerprint: "disk", title: "The disk is almost full", detail: "2 GB are free." });
    expect(notOver()).toEqual([
      { fingerprint: "crash:app_shop", kind: "crash", ignored: true, again: false, targetId: "app_shop", targetName: "shop", openedAt: expect.any(Number) },
      { fingerprint: "disk", kind: "disk", ignored: false, again: false, targetId: null, targetName: null, openedAt: expect.any(Number) },
    ]);
    closeIncident("disk");
    expect(notOver()).toHaveLength(1);
    closeIncident("crash:app_shop");
    run("UPDATE incidents SET opened_at = opened_at - 7200000, closed_at = closed_at - 3601000 WHERE fingerprint = 'crash:app_shop'");
    await openIncident({ kind: "disk", fingerprint: "disk", title: "The disk is almost full", detail: "2 GB are free." });
    await openIncident(crash);
    expect(notOver().map(({ fingerprint, again }) => [fingerprint, again])).toEqual([["disk", true], ["crash:app_shop", false]]);
  });
});
