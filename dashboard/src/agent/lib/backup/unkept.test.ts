import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const now = vi.hoisted(() => ({ services: [] as { appName: string; name: string; kind: string }[] | null, loses: {} as Record<string, object>, asked: [] as string[] }));
vi.mock("../gateway/workspace", () => ({ systemWorkspace: async () => { if (!now.services) throw new Error("ECONNREFUSED"); return { services: now.services, projects: [] }; } }));
vi.mock("../loss", async (original) => ({
  ...await original<object>(),
  whatGetsLost: async ({ appName }: { appName: string }, change: string) => { now.asked.push(`${appName}: ${change}`); return now.loses[appName] ?? { state: "nothing", places: [], more: 0 }; },
}));
import { changeSettings, DEFAULT_SETTINGS } from "../core/settings";
import type { Service } from "../dokploy";
import type { Copy } from "./types";
import { lookOutside, lostFor, unkeptOf, unkeptWords } from "./unkept";

const today = () => now.services as unknown as Service[];
/** Two apps use the same saved data. */
const copy = { parts: [{ kind: "volume", owner: "shop,shop-admin", name: "shop-data", bytes: 1, info: "" }], only: [] } as unknown as Copy;

beforeEach(() => {
  changeSettings("backup", { ...DEFAULT_SETTINGS.backup });
  now.services = [["shop", "Shop", "application"], ["shop-admin", "Admin", "application"], ["films", "Films", "compose"], ["diary", "Diary", "application"]].map(([appName, name, kind]) => ({ appName, name, kind }));
  now.loses = {
    shop: { state: "something", places: ["/srv/orders.txt", "/srv/bills", "/srv/a"], more: 2 }, films: { state: "something", places: ["/config/list.db"], more: 0 }, diary: { state: "unknown", places: [], more: 0 },
  };
  now.asked = [];
});

describe("what no copy has", () => {
  it("is known since the last copy, by the names of today", async () => {
    await lookOutside();
    expect(now.asked).toEqual(["shop: copy", "shop-admin: copy", "films: copy", "diary: copy"]);
    now.services = now.services!.filter(({ appName }) => appName !== "films").map((one) => (one.appName === "shop" ? { ...one, name: "Bakery" } : one));
    const unkept = unkeptOf(today());
    expect(unkept).toEqual([{ app: "shop", name: "Bakery", where: "/srv/orders.txt, /srv/bills, /srv/a and 2 more" }, { app: "diary", name: "Diary", where: "Switchyard couldn't look into it" }]);
    expect(unkeptWords(unkept)).toBe("What apps had saved outside of their storage isn't in it: Bakery (/srv/orders.txt, /srv/bills, /srv/a and 2 more), Diary (Switchyard couldn't look into it)");
    // The next copy knows better.
    now.loses = {};
    await lookOutside();
    expect(unkeptWords(unkeptOf(today()))).toBe("");
  });

  it("stays known when Dokploy doesn't answer", async () => {
    await lookOutside();
    const services = today();
    now.services = null;
    await expect(lookOutside()).rejects.toThrow();
    expect(unkeptOf(services)).toHaveLength(3);
  });

  it("gets lost when something is put back: by every app that starts anew for it", async () => {
    const shop = "What “Shop” has saved in /srv/orders.txt, /srv/bills, /srv/a and 2 more gets lost, because it isn't in that copy";
    expect(await lostFor({ copy, apps: ["shop-admin"] })).toEqual([shop]);
    expect(now.asked).toEqual(["shop: copy", "shop-admin: copy"]);
    // A stack is only stopped for it.
    now.asked = [];
    await lostFor({ copy, apps: ["films"] });
    expect(now.asked).toEqual(["films: stop"]);
    expect(await lostFor({ copy, apps: [] })).toEqual([
      shop, "What “Films” has saved in /config/list.db gets lost, because it isn't in that copy",
      "What “Diary” has saved outside of its storage gets lost, because it isn't in that copy. Switchyard couldn't find out whether there is something",
    ]);
  });
});
