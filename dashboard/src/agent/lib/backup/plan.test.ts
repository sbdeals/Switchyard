import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("../assistant/engine", () => ({ report: vi.fn() }));
const now = vi.hoisted(() => ({ services: [] as unknown[] | null }));
vi.mock("../gateway/workspace", () => ({ systemWorkspace: async () => { if (!now.services) throw new Error("no answer"); return { services: now.services, projects: [] }; } }));
const settings = vi.hoisted(() => ({ readable: true }));
vi.mock("./present", () => ({ settingsReadable: async () => settings.readable }));
import { changeSettings } from "../core/settings";
import { writeDown } from "./copies";
import { planRestore } from "./plan";
import type { Copy } from "./types";

const service = (appName: string, name: string, env = "") => ({ id: appName, appName, name, env, kind: "application", projectId: "p", projectName: "Home" });
const COPY: Copy = {
  id: "2026-12-25T02-00-00Z", reason: "night", startedAt: Date.parse("2026-12-25T02:00:00Z"), finishedAt: Date.parse("2026-12-25T02:01:00Z"), bytes: 812, only: [],
  parts: [
    { kind: "dokploy", owner: "dokploy-postgres", name: "dokploy-postgres", bytes: 9, info: "postgres" },
    { kind: "database", owner: "shop-db", name: "shop-db", bytes: 50, info: "postgres" }, { kind: "volume", owner: "shop,shop-admin", name: "shop-data", bytes: 300, info: "420" },
    { kind: "volume", owner: "lost", name: "lost-data", bytes: 5, info: "0" }, { kind: "missing", owner: "page", name: "page-data", bytes: 0, info: "?" },
  ],
  apps: [["shop", "application", "Shop"], ["shop-admin", "application", "Admin"], ["shop-db", "postgres", "Shop database"], ["lost", "application", "Lost"], ["page", "application", "Page"]]
    .map(([app, kind, name]) => ({ app, kind, id: app, name, project: "Home" })),
  test: { state: "ok", at: 1, servers: 1, tables: 1, files: 0, what: "", why: "" },
};

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2026-12-26T12:00:00Z"), toFake: ["Date"] });
  changeSettings("backup", { timezone: "Europe/Berlin" });
  settings.readable = true;
  now.services = [service("shop", "Shop", "DATABASE_URL=postgresql://shop:x@shop-db:5432/shop"), service("shop-admin", "Admin"), service("shop-db", "Shop database"), service("page", "Page"), service("blog-x1", "Blog")];
  writeDown({ copies: [COPY], folder: { free: 1, size: 1, disk: "same" } });
});

describe("what will happen", () => {
  it("one app: from when it is, what is lost, who else is affected, and the way back", async () => {
    const plan = await planRestore(COPY.id, ["shop"]);
    expect(plan.title).toBe("Put “Shop” back as it was on December 25, 3:00 AM");
    expect(plan.why).toBe("What was saved in it since then will be gone.");
    expect(plan.lines).toEqual([
      "“Admin” uses the same saved data, so it goes back, too",
      "Its settings stay as they are now",
      "First, a copy of how it is now is made. With it you can undo this",
      "It is off for a few minutes",
    ]);
    expect(plan.also).toEqual([{ app: "shop-db", name: "Shop database" }]);
  });

  it("together with its database, that is no question any more", async () => {
    const plan = await planRestore(COPY.id, ["shop", "shop-db"]);
    expect(plan.title).toBe("Put “Shop” and “Shop database” back as they were on December 25, 3:00 AM");
    expect(plan.also).toEqual([]);
    expect(plan.lines).toContain("Their settings stay as they are now");
  });

  it("says that what an app keeps beside its compose file only comes back with everything", async () => {
    const stack = (appName: string, name: string) => ({ ...service(appName, name), kind: "compose", composeFile: "services: { web: { volumes: [ data:/data, ../files/photos:/photos ] } }" });
    now.services = [stack("shop", "Shop"), stack("page", "Page")];
    expect((await planRestore(COPY.id, ["shop"])).lines).toContain("What “Shop” has in the folder beside its compose file (../files) stays as it is now, unless it is a database. Only putting everything back brings that back, too");
    await expect(planRestore(COPY.id, ["page"])).rejects.toThrow("What “Page” saves is in the folder beside its compose file (../files). That only comes back when everything is put back.");
    writeDown({ copies: [{ ...COPY, parts: COPY.parts.slice(1) }], folder: { free: 1, size: 1, disk: "same" } });
    await expect(planRestore(COPY.id, ["page"])).rejects.toThrow("“Page” has no saved data in this copy");
  });

  it("a deleted app comes back with its settings", async () => {
    const plan = await planRestore(COPY.id, ["lost"]);
    expect(plan.lines).toContain("“Lost” was deleted since. It comes back with its settings and is put online again");
    expect(plan.lines.join()).not.toMatch(/settings stay/);
    expect(plan.why).toBe("");
  });

  it("doesn't let an app that had saved nothing sound like a loss, and names a real one", async () => {
    const bare = { ...COPY, apps: [...COPY.apps, { app: "menu", kind: "application", id: "menu", name: "Menu", project: "Home" }] };
    writeDown({ copies: [bare], folder: { free: 1, size: 1, disk: "same" } });
    now.services = [service("shop", "Shop")];
    expect((await planRestore(COPY.id, ["menu"])).lines).toEqual(["“Menu” was deleted since. It comes back with its settings and is put online again. It had nothing saved"]);
    expect((await planRestore(COPY.id, ["page"])).lines).toEqual(["“Page” was deleted since. It comes back with its settings and is put online again. What it had saved couldn't be copied then, so it comes back empty"]);
  });

  it("says truly what a copy of only this app has: its data, not the app", async () => {
    writeDown({ copies: [{ ...COPY, only: ["lost"], parts: COPY.parts.slice(1) }], folder: { free: 1, size: 1, disk: "same" } });
    const plan = await planRestore(COPY.id, ["lost"]);
    expect(plan.title).toBe("Put what was saved in “Lost” back as it was on December 25, 3:00 AM");
    expect(plan.lines).toEqual(["“Lost” was deleted since, and this copy only has what was saved in it. The app itself doesn't come back. A complete copy has both"]);
  });

  it("everything: what is newer is named, and what isn't in it", async () => {
    const plan = await planRestore(COPY.id, []);
    expect(plan.title).toBe("Put everything back as it was on December 25, 3:00 AM");
    expect(plan.lines).toEqual([
      "“Blog” is newer than the copy and will be deleted",
      "“Page” isn't in this copy and may be missing afterwards",
      "First, how everything is now is copied. “Page” couldn't be copied last time. If it is like that again, what was saved there since then is gone for good",
      "Accounts and passwords are those from then, too. Whoever you have removed since can sign in again",
      "All apps are off for some minutes, and so is this page. It comes back by itself. If you have to sign in again, use the password from that day, and with two-step sign-in the phone or a spare code from then",
    ]);
  });

  it("says so when the copy is not to be trusted", async () => {
    writeDown({ copies: [{ ...COPY, test: null }], folder: { free: 1, size: 1, disk: "same" } });
    expect((await planRestore(COPY.id, ["shop"])).lines[0]).toBe("This copy was never tested");
    writeDown({ copies: [{ ...COPY, test: { ...COPY.test!, state: "failed", what: "shop-db" } }], folder: { free: 1, size: 1, disk: "same" } });
    expect((await planRestore(COPY.id, ["shop"])).lines[0]).toBe("This copy failed its test: “Shop database” couldn't be opened");
  });

  it("everything, also when Dokploy doesn't answer: that is the day it is for", async () => {
    now.services = null;
    settings.readable = false;
    const plan = await planRestore(COPY.id, []);
    expect(plan.lines).toEqual([
      "Dokploy, the program that runs your apps, doesn't answer. So Switchyard can't say which apps are newer than the copy. Those will be deleted",
      "“Page” isn't in this copy and may be missing afterwards",
      "First, how everything is now is copied. The settings of all your apps can't be read anymore, so this can't be undone as a whole: only single apps can be put back from that copy. “Page” couldn't be copied last time. If it is like that again, what was saved there since then is gone for good",
      "Accounts and passwords are those from then, too. Whoever you have removed since can sign in again",
      "All apps are off for some minutes, and so is this page. It comes back by itself. If you have to sign in again, use the password from that day, and with two-step sign-in the phone or a spare code from then",
    ]);
    expect(plan.without).toEqual(["dokploy", "page"]);
    await expect(planRestore(COPY.id, ["shop"])).rejects.toThrow("Dokploy, the program that runs your apps, doesn't answer right now, and without it a single app can't be put back. Try again in a minute. If it stays like this, put everything back.");
  });

  it("says before what of the present couldn't be copied last time", async () => {
    const without = async (...missing: string[]) => {
      const parts = missing.map((owner) => ({ kind: "missing" as const, owner, name: `${owner}-data`, bytes: 0, info: "Input/output error" }));
      writeDown({ copies: [COPY, { ...COPY, id: "2026-12-26T02-00-00Z", startedAt: COPY.startedAt + 86_400_000, parts: [...COPY.parts.filter(({ kind }) => kind !== "missing"), ...parts] }], folder: { free: 1, size: 1, disk: "same" } });
      return planRestore(COPY.id, []);
    };
    const plan = await without("shop", "switchyard");
    expect(plan.without).toEqual(["shop", "switchyard"]);
    expect(plan.lines).toContain("First, how everything is now is copied. “Shop” and Switchyard's own notes couldn't be copied last time. If it is like that again, what was saved there since then is gone for good");
    expect((await planRestore(COPY.id, ["shop"])).without).toEqual(["shop"]);
    expect((await planRestore(COPY.id, ["shop"])).lines).toContain("First, how it is now is copied. “Shop” couldn't be copied last time. If it is like that again, what was saved there since then is gone for good");
    expect((await planRestore(COPY.id, ["lost"])).without).toEqual([]);
    // Dokploy's database has been mended since.
    expect((await without("dokploy")).without).toEqual([]);
  });

  it("without what Dokploy knows, single apps only, and of a deleted one what was saved in it", async () => {
    writeDown({ copies: [{ ...COPY, parts: [...COPY.parts.slice(1), { kind: "missing", owner: "dokploy", name: "dokploy", bytes: 0, info: "It is damaged" }] }], folder: { free: 1, size: 1, disk: "same" } });
    await expect(planRestore(COPY.id, [])).rejects.toThrow("The settings of all your apps aren't in this copy, so everything can't be put back from it. Single apps can.");
    expect((await planRestore(COPY.id, ["shop"])).title).toBe("Put “Shop” back as it was on December 25, 3:00 AM");
    expect((await planRestore(COPY.id, ["lost"])).lines).toEqual(["“Lost” was deleted since, and this copy only has what was saved in it. The app itself doesn't come back. A complete copy has both"]);
  });

  it("refuses what can't work", async () => {
    await expect(planRestore("2020-01-01T00-00-00Z", [])).rejects.toThrow("This copy isn't there anymore.");
    await expect(planRestore(COPY.id, ["page"])).rejects.toThrow("“Page” has no saved data in this copy");
    await expect(planRestore(COPY.id, ["$(reboot)"])).rejects.toThrow("has no saved data in this copy");
    writeDown({ copies: [{ ...COPY, only: ["shop"] }], folder: { free: 1, size: 1, disk: "same" } });
    await expect(planRestore(COPY.id, [])).rejects.toThrow("only of “Shop”");
    now.services = null;
    writeDown({ copies: [COPY], folder: { free: 1, size: 1, disk: "same" } });
    await expect(planRestore(COPY.id, ["shop"])).rejects.toThrow(/without it a single app can't be put back/);
  });
});
