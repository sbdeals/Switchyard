import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("../assistant/engine", () => ({ report: vi.fn() }));
import type { Service } from "../dokploy";
import { all, run } from "../core/db";
import { addFailure, attempts, isGood, lastFailure, listCopies, newestCopy, viewOf, writeDown } from "./copies";
import { listen } from "./told";
import type { Copy } from "./types";

const copy = (change: Partial<Copy> = {}): Copy => ({
  id: "2026-12-26T03-00-00Z", reason: "night", startedAt: 1000, finishedAt: 2000, bytes: 812, only: [], parts: [], apps: [],
  test: { state: "ok", at: 3000, servers: 1, tables: 2, files: 0, what: "", why: "" }, ...change,
});
const heardOf = (copies: Copy[], listed = true) => ({ ...listen().heard, copies, folder: listed ? { free: 1, size: 2, disk: "same" as const } : null });
const service = (appName: string, name: string, more: Partial<Service> = {}) => ({ id: `id-${appName}`, appName, name, kind: "application", projectId: "p", projectName: "Home", env: "", ...more }) as Service;

beforeEach(() => run("DELETE FROM backups"));

describe("the list of copies", () => {
  it("is what lies in the folder", () => {
    writeDown(heardOf([copy(), copy({ id: "old", startedAt: 500, test: null, only: ["shop"], reason: "before" })]));
    expect(listCopies()).toEqual([copy(), copy({ id: "old", startedAt: 500, test: null, only: ["shop"], reason: "before" })]);
    writeDown(heardOf([copy({ bytes: 1 })]));
    expect(listCopies()).toEqual([copy({ bytes: 1 })]);
    // Without a list nothing is known, so nothing is forgotten.
    writeDown(heardOf([], false));
    expect(listCopies()).toHaveLength(1);
    writeDown(heardOf([]));
    expect(listCopies()).toEqual([]);
  });

  it("remembers what didn't work until something does", () => {
    const at = Date.now() - 5000;
    addFailure({ startedAt: at, reason: "night", why: "No room." });
    expect(lastFailure()).toEqual({ at, why: "No room." });
    writeDown(heardOf([copy({ startedAt: at - 1 })]));
    expect(lastFailure()).toEqual({ at, why: "No room." });
    // A copy of one app doesn't make up for it.
    writeDown(heardOf([copy({ startedAt: at + 1, only: ["shop"], reason: "before" })]));
    expect(lastFailure()).toEqual({ at, why: "No room." });
    writeDown(heardOf([copy({ startedAt: at + 1 })]));
    expect(lastFailure()).toBeNull();
    // Another folder was chosen, or everything was put back on another computer.
    writeDown(heardOf([]));
    expect(lastFailure()).toBeNull();
    expect(attempts()).toEqual([{ startedAt: at, good: false, night: true }]);
    addFailure({ startedAt: 1, reason: "night", why: "Long ago." });
    writeDown(heardOf([copy()]));
    expect(all("SELECT id FROM backups")).toHaveLength(2);
  });

  it("knows which nights are done: everything is in the copy, and it could be opened", () => {
    writeDown(heardOf([
      copy({ id: "a" }), copy({ id: "b", parts: [{ kind: "missing", owner: "x", name: "x", bytes: 0, info: "why" }] }), copy({ id: "c", reason: "owner", test: { ...copy().test!, state: "failed" } }),
      copy({ id: "d", test: { ...copy().test!, state: "skipped" } }), copy({ id: "e", only: ["shop"], reason: "before" }),
    ]));
    addFailure({ startedAt: 9000, reason: "night", why: "No room." });
    addFailure({ startedAt: 9000, reason: "night", why: "Stopped.", stopped: true });
    expect(attempts().map(({ good, night }) => [good, night])).toEqual([[true, true], [false, true], [false, false], [true, true], [false, true], [true, true]]);
    expect(lastFailure()?.why).toBe("No room.");
  });
});

describe("a date that is still to come", () => {
  const YEAR = 365 * 86_400_000;
  it("doesn't make a copy the newest", () => {
    writeDown(heardOf([copy({ id: "ahead", startedAt: Date.now() + YEAR }), copy({ id: "new", startedAt: 2000 }), copy({ id: "old" })]));
    expect(listCopies().map(({ id }) => id)).toEqual(["new", "old", "ahead"]);
    expect(newestCopy()?.id).toBe("new");
    expect(listCopies().map((one) => viewOf(one, null).ahead)).toEqual([false, false, true]);
    writeDown(heardOf([copy({ id: "ahead", startedAt: Date.now() + YEAR }), copy({ id: "only", only: ["shop"] })]));
    expect(newestCopy()).toBeNull();
  });
  it("doesn't make up for what went wrong, nor is it the last thing that did", () => {
    const at = Date.now() - 5000;
    addFailure({ startedAt: at, reason: "night", why: "No room." });
    addFailure({ startedAt: Date.now() + YEAR, reason: "night", why: "Next year." });
    expect(lastFailure()).toEqual({ at, why: "No room." });
    writeDown(heardOf([copy({ startedAt: Date.now() + YEAR })]));
    expect(lastFailure()).toEqual({ at, why: "No room." });
    // Nobody waits a year for it to be over.
    expect(all("SELECT id FROM backups WHERE status = 'failed'")).toHaveLength(1);
  });
});

describe("what can be put back", () => {
  it("a good one has everything in it and was tried out", () => {
    const missing = { kind: "missing" as const, owner: "shop", name: "shop-data", bytes: 0, info: "why" };
    expect([copy(), copy({ test: null }), copy({ test: { ...copy().test!, state: "skipped" } }), copy({ parts: [missing] })].map((one) => isGood(one))).toEqual([true, false, false, false]);
    // For one app it doesn't matter what is missing of another.
    expect([isGood(copy({ parts: [missing] }), "blog"), isGood(copy({ parts: [missing] }), "shop")]).toEqual([true, false]);
  });

  it("names the apps that can't come back alone, because they keep everything beside their compose file", () => {
    const parts = [{ kind: "dokploy" as const, owner: "dokploy-postgres", name: "dokploy-postgres", bytes: 9, info: "postgres" }, { kind: "volume" as const, owner: "shop", name: "shop-data", bytes: 5, info: "0" }];
    const apps = ["shop", "wiki", "page", "lost"].map((app) => ({ app, kind: "compose", id: app, name: app, project: "Home" }));
    const composeFile = "services: { web: { volumes: [ ../files/data:/data ] } }";
    const services = [service("shop", "Shop", { kind: "compose", composeFile }), service("wiki", "Wiki", { kind: "compose", composeFile }), service("page", "Page", { kind: "compose", composeFile: "services: { web: {} }" })];
    expect(viewOf(copy({ parts, apps }), services).beside).toBe("What “Wiki” saves is in the folder beside its compose file (../files). That only comes back when everything is put back.");
    expect([viewOf(copy({ parts, apps }), services.slice(2)).beside, viewOf(copy({ parts, apps }), null).beside, viewOf(copy({ parts: parts.slice(1), apps }), services).beside]).toEqual(["", "", ""]);
  });

  it("says which apps aren't offered, because they had saved nothing", () => {
    const parts = [{ kind: "dokploy" as const, owner: "dokploy-postgres", name: "dokploy-postgres", bytes: 9, info: "postgres" }, { kind: "volume" as const, owner: "shop", name: "shop-data", bytes: 5, info: "0" }];
    const apps = ["shop", "page", "guestbook", "lost"].map((app) => ({ app, kind: "application", id: app, name: app, project: "Home" }));
    const services = [service("shop", "Shop"), service("page", "Page"), service("guestbook", "Guestbook")];
    const seen = viewOf(copy({ parts: [...parts, { kind: "missing" as const, owner: "page", name: "page-data", bytes: 0, info: "why" }], apps }), services);
    // What is missing is named elsewhere, and a deleted one can be put back.
    expect([seen.choices.map(({ name }) => name), seen.empty]).toEqual([["lost", "Shop"], ["Guestbook"]]);
  });

  it("not everything without what Dokploy knows, and a deleted app only with its data", () => {
    const parts = [{ kind: "missing" as const, owner: "dokploy", name: "dokploy", bytes: 0, info: "It is damaged" }, { kind: "missing" as const, owner: "switchyard", name: "switchyard-data", bytes: 0, info: "" }, { kind: "database" as const, owner: "shop-db", name: "shop-db", bytes: 5, info: "postgres" }];
    const app = (name: string) => ({ app: name, kind: "application", id: name, name, project: "Home" });
    const view = viewOf(copy({ parts, apps: [app("page")] }), [service("shop-db", "Shop database", { projectName: "Office" })]);
    expect(view.whole).toBe(false);
    expect(view.missing).toEqual(["the settings of all your apps", "Switchyard's own notes"]);
    expect(view.choices).toEqual([{ app: "shop-db", name: "Shop database", project: "Office", kind: "database", bytes: 5, gone: false, data: true }]);
    const known = { kind: "dokploy" as const, owner: "dokploy-postgres", name: "dokploy-postgres", bytes: 9, info: "postgres" };
    expect([viewOf(copy({ parts: [known] }), null).whole, viewOf(copy({ only: ["shop"] }), null).whole]).toEqual([true, false]);
    // Its folder is missing.
    expect(viewOf(copy({ parts: [known, { ...parts[0], name: "/etc/dokploy" }] }), null).whole).toBe(false);
  });

  const full = copy({
    parts: [
      { kind: "dokploy", owner: "dokploy-postgres", name: "dokploy-postgres", bytes: 9, info: "postgres" },
      { kind: "database", owner: "shop-db", name: "shop-db", bytes: 50, info: "postgres" },
      { kind: "database", owner: "switchyard-metrics", name: "switchyard-metrics", bytes: 50, info: "postgres" },
      { kind: "volume", owner: "shop,shop-admin", name: "shop-data", bytes: 300, info: "420" },
      { kind: "volume", owner: "shop", name: "shop-more", bytes: 1, info: "0" },
      { kind: "volume", owner: "jellyfin", name: "films", bytes: 7, info: "0" },
      { kind: "volume", owner: "switchyard-assistant,switchyard-door", name: "switchyard-assistant-data", bytes: 8, info: "0" },
      { kind: "volume", owner: "", name: "nobody", bytes: 8, info: "0" },
      { kind: "notes", owner: "switchyard", name: "switchyard-data", bytes: 8, info: "" },
      { kind: "missing", owner: "shop", name: "shop-cache", bytes: 0, info: "It was started again and again." },
      { kind: "outside", owner: "shop", name: "/srv/photos", bytes: 0, info: "" },
      { kind: "outside", owner: "my-other-project", name: "big-data", bytes: 0, info: "big" }, { kind: "outside", owner: "", name: "old-stuff", bytes: 0, info: "big" },
    ],
    apps: [
      { app: "shop", kind: "application", id: "1", name: "Shop then", project: "Home" }, { app: "shop-admin", kind: "application", id: "2", name: "Admin", project: "Home" },
      { app: "shop-db", kind: "postgres", id: "3", name: "Shop database", project: "Home" }, { app: "page", kind: "application", id: "4", name: "Page", project: "Home" },
      { app: "lost", kind: "application", id: "5", name: "Lost", project: "Home" },
    ],
  });

  it("every app that has saved data, those that are gone, and what isn't an app of Dokploy", () => {
    const view = viewOf(full, [service("shop", "Shop"), service("shop-admin", "Admin"), service("shop-db", "Shop database"), service("page", "Page")]);
    expect(view.choices).toEqual([
      { app: "shop-admin", name: "Admin", project: "Home", kind: "app", bytes: 300, gone: false, data: true },
      { app: "lost", name: "Lost", project: "Home", kind: "app", bytes: 0, gone: true, data: false },
      { app: "shop", name: "Shop", project: "Home", kind: "app", bytes: 301, gone: false, data: true },
      { app: "shop-db", name: "Shop database", project: "Home", kind: "database", bytes: 50, gone: false, data: true },
      { app: "jellyfin", name: "jellyfin", project: "", kind: "app", bytes: 7, gone: false, data: true },
      { app: "switchyard-assistant", name: "Your assistant’s memory and files", project: "", kind: "app", bytes: 8, gone: false, data: true },
    ]);
    expect(view.missing).toEqual(["Shop"]);
    expect(view.outside).toEqual([{ app: "Shop", folder: "/srv/photos" }]);
    expect(view.tooBig).toEqual(["big-data (my-other-project)", "old-stuff"]);
    expect(view).not.toHaveProperty("parts");
  });

  it("while Dokploy doesn't answer, nothing is called gone", () => {
    expect(viewOf(full, null).choices.some(({ gone }) => gone)).toBe(false);
  });
});
