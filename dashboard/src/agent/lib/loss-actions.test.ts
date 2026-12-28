import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Loss } from "./loss";

vi.mock("server-only", () => ({}));
const own = vi.hoisted(() => ({ loses: {} as Record<string, object>, asked: [] as unknown[][], services: [] as object[], fails: null as Error | null }));
vi.mock("./loss", async (original) => ({
  ...(await original<object>()),
  whatGetsLost: async (app: { appName: string }, ...more: unknown[]): Promise<Loss> => {
    own.asked.push([app.appName, ...more]);
    return { state: "nothing", places: [], more: 0, early: false, parts: [], ...own.loses[app.appName] };
  },
}));
vi.mock("./dokploy", async (original) => ({
  ...(await original<object>()), loadWorkspace: async () => { if (own.fails) throw own.fails; return { services: own.services, projects: [] }; },
}));

import { whatGetsLostAction } from "../app/loss-actions";

const service = (id: string, extra: object = {}) => ({ id, name: id, appName: `${id}-x1`, kind: "application", ...extra });
const loses = async (...ids: string[]) => {
  const result = await whatGetsLostAction(ids, "deploy");
  return result.ok ? result.loses : result.error;
};

beforeEach(() => Object.assign(own, {
  asked: [], fails: null, loses: { "shop-x1": { state: "something", places: ["/srv/orders.txt", "/app/data"], more: 2 } },
  services: [service("shop"), service("calm"), service("stack", { kind: "compose", composeType: "docker-compose" }), service("far", { serverId: "s1" })],
}));

describe("what gets lost, on a page", () => {
  it("is said for the ones that lose something, with the way to keep it", async () => {
    own.loses["stack-x1"] = { state: "something", places: ["/data"] };
    expect(await loses("shop", "calm", "stack", "a stranger's")).toEqual({
      shop: "What shop has saved in /srv/orders.txt, /app/data and 2 more gets lost, and nobody can bring it back. To keep it, cancel and give it storage first, under Volumes & mounts.",
      stack: "What stack has saved in /data can get lost, and nobody can bring it back. To keep it, cancel and copy it out of the app first.",
    });
    expect(own.asked.map(([name]) => name)).toEqual(["shop-x1", "calm-x1", "stack-x1"]);
  });

  it("isn't called nothing when nobody could find out", async () => {
    own.loses = { "shop-x1": { state: "unknown" }, "far-x1": { state: "unknown" } };
    const unsure = (name: string) => `If ${name} has saved something outside of its storage, that gets lost, and nobody can bring it back. Switchyard couldn't find out whether it has.`;
    expect(await loses("shop", "far")).toEqual({ shop: `${unsure("shop")} To keep it, cancel and give it storage first, under Volumes & mounts.`, far: unsure("far") });
  });

  it("is one more thing in the list of what is deleted", async () => {
    expect(await whatGetsLostAction(["shop"], "remove")).toEqual({ ok: true, loses: { shop: "What it has saved in /srv/orders.txt, /app/data and 2 more" } });
    own.loses = { "shop-x1": { state: "unknown" } };
    expect(await whatGetsLostAction(["shop"], "remove")).toEqual({ ok: true, loses: { shop: "Whatever it has saved outside of its storage" } });
  });

  it("stops everything when it can't be looked at", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    own.fails = new Error("Dokploy is away");
    expect(await loses("shop")).toBe("Nothing was changed, because Switchyard couldn't look at what would get lost. Please try again.");
  });
});
