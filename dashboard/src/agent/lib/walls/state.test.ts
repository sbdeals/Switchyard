import { describe, expect, it, vi } from "vitest";
import type { Look, Place } from "./docker";

vi.mock("server-only", () => ({}));
vi.mock("../dokploy", () => ({}));
vi.mock("../core/settings", () => ({}));
const docker = vi.hoisted(() => ({ look: async (): Promise<unknown> => null }));
vi.mock("./docker", () => ({ look: () => docker.look() }));
import { app, net, place, project } from "./pretend";
import { doorsTo, judge, modeFor } from "./state";
import { inSentences, isClosed, notesOn } from "./words";

const WALL = "switchyard-wall-shop";
const SHARED = "dokploy-network";
const seen = (places: Place[], walls = [WALL]): Look => ({ networks: [net(SHARED), ...walls.map((name) => net(name))], places, routers: [] });
const open = (port: number | null) => ({ port, here: false });
const web = app("web"), db = app("db", "postgres"), blog = app("blog", "compose");
const shop = project("shop", web, db, blog);

describe("what a project's wall looks like", () => {
  it("is open without a wall, whatever is saved", () => {
    expect(judge(shop, seen([place("web-x1", [SHARED])], []))).toMatchObject({ state: "open", outside: ["web"], apps: 3 });
  });

  it("is walled when nothing of it can be reached from another project", () => {
    const parts = [place("blog-x1", ["blog-x1_default"], { part: "db", kind: "container" }), place("blog-x1", ["switchyard-stack-blog", WALL], { part: "web", kind: "container" })];
    expect(judge(shop, seen([place("web-x1", [WALL]), place("db-x1", [WALL]), ...parts, place("other-x1", [SHARED])]))).toMatchObject({ state: "walled", outside: [], gaps: [], doors: [] });
  });

  it("names what is still outside when it is half done", () => {
    expect(judge(shop, seen([place("web-x1", [WALL, SHARED]), place("db-x1", [WALL])]))).toMatchObject({ state: "partly", outside: ["web"] });
    // Nothing is behind it yet.
    expect(judge(shop, seen([place("web-x1", [SHARED])]))).toMatchObject({ state: "open" });
  });

  it("notices a network that is shared in another way", () => {
    const both = [place("web-x1", [WALL, "our-own"]), place("other-x1", ["our-own"])];
    expect(judge(shop, seen(both))).toMatchObject({ state: "partly", outside: ["web"] });
    expect(judge(shop, seen([both[0], place("db-x1", [WALL, "our-own"])]))).toMatchObject({ state: "walled" });
    // The wall of another project is not a wall for this one.
    expect(judge(shop, seen([place("web-x1", [WALL, "switchyard-wall-other"]), place("o-x1", ["switchyard-wall-other"])]))).toMatchObject({ outside: ["web"] });
  });

  it("isn't closed while an app of another project stands behind it, but what belongs to nobody else is fine", () => {
    const seenBoth = seen([place("web-x1", [WALL]), place("moved-x1", [WALL])]);
    const wall = { ...judge(shop, seenBoth, [app("moved")]), joins: true };
    expect(wall).toMatchObject({ state: "walled", gaps: [{ app: "moved", free: "guest" }] });
    expect(isClosed(wall)).toBe(false);
    expect(inSentences(wall)).toBe("shop is walled off, with a gap. moved belongs to another project now, but still stands behind this wall. Deploy it again, and it moves.");
    expect(judge(shop, seenBoth)).toMatchObject({ state: "walled", gaps: [] });
    // The one that came from there reaches its old project, and that one reaches it.
    expect(judge(project("other", app("moved")), seen([place("web-x1", [WALL]), place("moved-x1", [WALL])], [WALL, "switchyard-wall-other"]), [web])).toMatchObject({ outside: ["moved"] });
  });

  it("knows a part that uses the network of another container", () => {
    const vpn = place("vpn-x1", [WALL], { part: "vpn", kind: "container" });
    const rider = (rides: string) => seen([vpn, place("blog-x1", [], { part: "films", kind: "container", rides })]);
    expect(judge(shop, rider(vpn.id))).toMatchObject({ gaps: [{ app: "blog", free: "network" }] });
    expect(judge(project("shop", app("vpn", "compose"), blog), rider(vpn.id))).toMatchObject({ state: "walled", gaps: [] });
    // Of the router, or of something else that isn't an app.
    expect(judge(shop, rider("router"))).toMatchObject({ gaps: [{ app: "blog", free: "network" }] });
  });

  it("says what no wall can hold, and which doors the owner opened", () => {
    expect(judge(shop, seen([place("web-x1", [WALL], { doors: [open(8080), open(8080)] }), place("blog-x1", ["host"], { free: "network", doors: [open(null)] })])))
      .toMatchObject({ state: "walled", gaps: [{ app: "blog", free: "network" }], doors: [{ app: "web", id: "web", port: 8080, here: false }, { app: "blog", id: "blog", port: null, here: false }] });
  });

  it("asks Docker for the doors of one app, and takes one that is open to others for open", async () => {
    docker.look = async () => seen([
      place("web-x1", [WALL], { doors: [{ port: 81, here: true }, { port: 80, here: true }] }), place("web-x1", [WALL], { part: "b", doors: [open(80)] }), place("db-x1", [WALL], { doors: [open(5432)] }),
    ]);
    expect(await doorsTo("web-x1")).toEqual([{ port: 81, here: true }, open(80)]);
    expect(await doorsTo("blog-x1")).toEqual([]);
  });

  it("is open when its wall was taken down, although its network stays for what can't start without it", () => {
    const down = (places: Place[]) => judge(shop, seen(places), [], ["shop"]);
    const diary = place("blog-x1", [WALL, SHARED], { part: "web", kind: "container", home: WALL });
    expect(down([diary, place("db-x1", [SHARED]), place("blog-x1", ["blog-x1_default"], { part: "db", kind: "container" })])).toMatchObject({ state: "open" });
    // Nobody reaches these from outside, and still nothing holds them back.
    expect(down([place("blog-x1", ["blog-x1_default"], { part: "db", kind: "container" })])).toMatchObject({ state: "open" });
    expect(down([])).toMatchObject({ state: "empty" });
    // The way down ended before its end.
    expect(down([diary, place("db-x1", [WALL])])).toMatchObject({ state: "partly" });
    expect(down([diary, place("blog-x1", [WALL], { part: "api", kind: "container" })])).toMatchObject({ state: "partly" });
    expect(down([place("web-x1", [WALL]), place("db-x1", [WALL])])).toMatchObject({ state: "walled" });
  });

  it("is empty until something in it starts, unless its wall is there already", () => {
    expect(judge(project("shop"), seen([]))).toMatchObject({ state: "empty" });
    expect(judge(shop, seen([], []))).toMatchObject({ state: "empty" });
    expect(judge(shop, seen([]))).toMatchObject({ state: "walled" });
  });

  it("can't vouch for another computer", () => {
    const far = app("far", "application", { remote: true });
    expect(judge(project("shop", web, far), seen([place("web-x1", [WALL])]))).toMatchObject({ state: "walled", gaps: [{ app: "far", free: "remote" }] });
    expect(judge(project("shop", far), seen([], []))).toMatchObject({ state: "open" });
  });
});

describe("where a new version of an app starts", () => {
  const on = { newProjects: true, open: [] };
  const mode = (id: string, places: Place[], { walls = [WALL], settings = on }: { walls?: string[]; settings?: { newProjects: boolean; open: string[] } } = {}) => modeFor(shop, id, seen(places, walls), settings);

  it("is behind a wall in a new project, unless the owner doesn't want that", () => {
    expect(mode("web", [], { walls: [] })).toBe("wall");
    expect(mode("web", [], { walls: [], settings: { newProjects: false, open: [] } })).toBe("open");
    expect(mode("web", [], { walls: [], settings: { newProjects: true, open: ["shop"] } })).toBe("open");
    expect(mode("web", [], { settings: { newProjects: true, open: ["shop"] } })).toBe("open");
  });

  it("stays with the others in a project that runs in the open", () => {
    expect(mode("web", [place("db-x1", [SHARED])], { walls: [] })).toBe("open");
    // Also the only app of a project: it moves when somebody says so, not with its next version.
    expect(mode("web", [place("web-x1", [SHARED])], { walls: [] })).toBe("open");
  });

  it("is behind the wall that is there, also while new projects get none", () => {
    expect(mode("web", [place("db-x1", [WALL])], { settings: { newProjects: false, open: [] } })).toBe("wall");
  });

  it("reaches both sides while a move is half done", () => {
    expect(mode("web", [place("web-x1", [SHARED]), place("db-x1", [SHARED])])).toBe("both");
    expect(mode("web", [place("web-x1", [SHARED, WALL]), place("db-x1", [SHARED])])).toBe("both");
    expect(mode("new", [place("db-x1", [SHARED])])).toBe("both");
    // Everything it talks to is already there.
    expect(mode("web", [place("web-x1", [SHARED]), place("db-x1", [SHARED, WALL])])).toBe("wall");
  });

  it("doesn't come out again because somebody put a new app outside", () => {
    const stray = place("blog-x1", [SHARED]);
    expect(mode("web", [place("web-x1", [WALL]), stray])).toBe("wall");
    expect(mode("new", [place("web-x1", [WALL]), stray])).toBe("wall");
  });
});

describe("what is said about a wall", () => {
  const wall = { id: "shop", name: "Shop", state: "walled", apps: 3, joins: true, outside: [], gaps: [], doors: [] } as const;
  const say = (extra: object) => notesOn({ ...wall, ...extra } as Parameters<typeof notesOn>[0]);

  it("is nothing where it simply holds, and everything where it doesn't", () => {
    expect(say({})).toEqual([]);
    expect(say({ state: "open", outside: ["Web"], doors: [{ app: "Web", port: 80 }] })).toEqual([]);
    expect(say({ gaps: [{ app: "Home", free: "network" }, { app: "Watch", free: "docker" }], doors: [{ app: "Home", port: null }, { app: "Database", port: 5432 }] })).toEqual([
      "Home uses a network that isn't its own, so no wall holds it.", "Watch may steer everything on this computer, so no wall holds it.",
      "There is a way around the wall: port 5432 of this computer is open and leads straight to Database.",
    ]);
    expect(say({ state: "partly", outside: ["Web", "Blog", "Database"] })).toEqual(["Other projects still reach Web, Blog and Database."]);
    expect(say({ state: "empty" })).toEqual(["What you put in it starts behind a wall."]);
    expect(say({ state: "empty", joins: false })).toEqual(["What you put in it is open to the others."]);
  });
});
