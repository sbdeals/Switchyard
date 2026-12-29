import { beforeEach, describe, expect, it, vi } from "vitest";
import type { World } from "./pretend";

vi.mock("server-only", () => ({}));
const own = vi.hoisted(() => ({ world: undefined as unknown as World, settings: { newProjects: true, open: [] as string[], heeded: null }, written: [] as { title: string; error?: string }[], services: [] as object[], waited: [] as string[], pages: (() => ({ ok: true, words: "opens" })) as (host: string) => { ok: boolean; words: string }, group: undefined as object | undefined, arrived: [] as string[], loses: {} as Record<string, object> }));
vi.mock("../service-routing", () => ({ lacksServiceAddresses: () => true }));
vi.mock("../core/settings", () => ({ getSettings: () => own.settings, changeSettings: (_: string, patch: object) => Object.assign(own.settings, patch) }));
vi.mock("../core/live", () => ({ publish: vi.fn() }));
vi.mock("../core/grouping", () => ({
  currentGroup: () => own.group,
  asOneAction: async ({ title }: { title: string }, work: () => Promise<unknown>) => {
    try { const value = await work(); own.written.push({ title }); return { value }; } catch (error) { own.written.push({ title, error: (error as Error).message }); throw error; }
  },
}));
vi.mock("../dokploy", () => {
  const send = (path: string, init?: object) => own.world.dokploy(path, init);
  return { quietly: send, request: send, hasSystemCredentials: () => true, withSystemSession: (work: () => unknown) => work() };
});
vi.mock("../loss", async (original) => ({
  ...(await original<object>()),
  whatGetsLost: async ({ kind, appName }: { kind: string; appName: string }) => ({ state: "nothing", places: [], more: 0, ...own.loses[`${kind} ${appName}`] }),
}));
vi.mock("../gateway/workspace", () => ({
  systemWorkspace: async () => ({ services: own.services, projects: [] }), domainsOf: ({ domains = [] }: { domains?: object[] }) => domains,
}));
vi.mock("../watch/page-check", () => ({
  checkPage: async ({ host }: { host: string }) => own.pages(host),
  waitForPage: async ({ host }: { host: string }, { forMs }: { forMs: number }) => { own.waited.push(`${host} ${forMs}`); return own.pages(host); },
}));
vi.mock("./docker", () => {
  class DidNotStart extends Error {}
  const pass = (name: "connect" | "disconnect" | "leadVisitors" | "removeNetwork" | "look" | "dockerNetworks") => (...args: never[]) => (own.world[name] as (...all: never[]) => unknown)(...args);
  return {
    DidNotStart, connect: pass("connect"), disconnect: pass("disconnect"), leadVisitors: pass("leadVisitors"), removeNetwork: pass("removeNetwork"),
    look: pass("look"), dockerNetworks: pass("dockerNetworks"), arrived: async (id: string) => { own.arrived.push(id); },
    switchService: async (id: string, networks: string[], { signal }: { signal?: AbortSignal }) => {
      signal?.throwIfAborted();
      await own.world.switchService(id, networks).catch((error) => { throw error.message === "sick" ? new DidNotStart(id) : error; });
    },
  };
});

import { jobEnd, stopJob } from "../core/jobs";
import { moveProject, planMove } from "./move";
import { availableNetworks, idleNetworks } from "./networks";
import { World as Pretend, net, place } from "./pretend";
import { settle } from "./settle";
import { readWalls } from "./state";

const OWNER = { kind: "owner", name: "Sam" } as const;
const WALL = "switchyard-wall-shop";
const SHARED = "dokploy-network";
const FILE = "services:\n  web: { image: x }\n  db: { image: y }\n";
let world: World;

/** A page, its saved data and a stack with a page of its own. */
function shop(): void {
  world.addProject("shop");
  world.add("shop", "application", "web", [SHARED], { deployments: [{ status: "done" }] });
  world.add("shop", "postgres", "db", [SHARED]);
  world.add("shop", "compose", "blog", undefined, { sourceType: "raw", composeFile: FILE, domains: [{ serviceName: "web" }], deployments: [{ status: "done" }] });
  world.networks.push(net("blog-x1_default", { fit: false, stack: "blog-x1" }));
  world.places.push(
    place("blog-x1", [SHARED, "blog-x1_default"], { kind: "container", part: "web", routed: true }),
    place("blog-x1", ["blog-x1_default"], { kind: "container", part: "db" }),
  );
}
const on = (id: string) => world.places.find((one) => one.id === id)!.networks;
const steps = () => world.calls.filter((call) => /^(connect|disconnect|switch|lead|let go|compose.redeploy)/.test(call));

async function move(walled: boolean) {
  const job = await moveProject("shop", walled, OWNER);
  const end = jobEnd(job.id);
  await vi.runAllTimersAsync();
  return (await end)!;
}

beforeEach(() => {
  vi.useFakeTimers();
  world = own.world = new Pretend();
  own.written = [];
  own.services = [];
  own.pages = () => ({ ok: true, words: "opens" });
  own.arrived = [];
  own.loses = {};
  own.settings = { newProjects: true, open: [], heeded: null };
});

/** Whoever talks to whom, in every moment of a move. */
function nobodyLosesAnybody(): string[] {
  const lost: string[] = [];
  world.watch = () => {
    for (const [a, b] of [["router", "web-x1"], ["router", "blog-x1-web"], ["web-x1", "db-x1"], ["web-x1", "blog-x1-web"], ["blog-x1-web", "blog-x1-db"]]) {
      if (!world.meet(a, b)) lost.push(`${a} and ${b} after ${steps().at(-1)}`);
    }
  };
  return lost;
}

describe("a project goes behind a wall", () => {
  it("shows real project status but makes no network edits on older Dokploy", async () => {
    shop();
    const send = world.dokploy;
    world.dokploy = async (path, init) => {
      if (path === "network.all") throw Object.assign(new Error("No such procedure"), { status: 404 });
      return send(path, init);
    };
    expect(await availableNetworks()).toBeNull();
    expect(await readWalls()).toMatchObject([{ id: "shop", state: "open" }]);
    expect(await idleNetworks()).toEqual([]);
    await expect(planMove("shop", true)).rejects.toThrow("Update Dokploy");
    await expect(moveProject("shop", true, OWNER)).rejects.toThrow("Update Dokploy");
    expect(world.calls).toEqual([]);
    expect(own.settings.open).toEqual([]);
  });

  it("does not mistake a network registry error for an unsupported version", async () => {
    world.broken["network.all"] = "server error";
    await expect(availableNetworks()).rejects.toThrow("server error");
  });

  it("in an order in which everybody always reaches everybody", async () => {
    shop();
    const lost = nobodyLosesAnybody();
    expect(await move(true)).toMatchObject({ state: "done", note: "shop is walled off" });
    expect(lost).toEqual([]);
    expect(["web-x1", "db-x1", "blog-x1-web", "blog-x1-db"].map(on)).toEqual([[WALL], [WALL], ["blog-x1_default", WALL], ["blog-x1_default"]]);
    // The next version of each starts there as well.
    expect(world.belongs("application", "web")).toEqual([[WALL], true]);
    expect(world.belongs("postgres", "db")).toEqual([[WALL], true]);
    expect(world.belongs("compose", "blog")).toEqual([["web", ["switchyard-stack-blog", WALL], true], ["db", ["switchyard-stack-blog"], true]]);
    expect(own.written).toEqual([{ title: "Put a wall around shop" }]);
  });

  it("without a restart of a stack, and with somebody who leads its visitors the new way", async () => {
    shop();
    await move(true);
    expect(steps().filter((call) => call.includes("blog") || call === "let go")).toEqual([
      `connect ${WALL} blog-x1-web`, "connect blog-x1_default router", `lead blog-x1-web over ${WALL}`, `disconnect ${SHARED} blog-x1-web`, "let go",
    ]);
  });

  it("and out again, in the same way", async () => {
    shop();
    await move(true);
    // As it is after the next version: made behind the wall.
    world.networks.push(net("switchyard-stack-blog"));
    for (const id of ["blog-x1-web", "blog-x1-db"]) world.places.find((one) => one.id === id)!.networks = ["switchyard-stack-blog", ...(id.endsWith("web") ? [WALL] : [])];
    world.routers[0].networks.push("switchyard-stack-blog");
    const lost = nobodyLosesAnybody();
    world.calls = [];
    expect(await move(false)).toMatchObject({ state: "done", note: "shop is open to the other projects" });
    expect(lost).toEqual([]);
    expect(["web-x1", "db-x1", "blog-x1-web", "blog-x1-db"].map(on)).toEqual([[SHARED], [SHARED], ["switchyard-stack-blog", SHARED], ["switchyard-stack-blog"]]);
    expect(world.networks.map(({ name }) => name)).not.toContain(WALL);
    expect(world.belongs("application", "web")).toEqual([[], false]);
    expect(world.belongs("compose", "blog")).toEqual([]);
    // It stays open when something new is added.
    expect(own.settings.open).toEqual(["shop"]);
    await move(true);
    expect(own.settings.open).toEqual([]);
  });

  it("a stack that was put online behind the wall can still start again when that is down, and nobody takes the project for walled off", async () => {
    world.addProject("shop");
    world.networks.push(net(WALL));
    world.rows.push({ networkId: "w", name: WALL });
    world.routers[0].networks.push(WALL);
    world.add("shop", "compose", "diary", undefined, { sourceType: "raw", composeFile: "services:\n  web: { image: x }\n", domains: [{ serviceName: "web" }] });
    // Made with it: its container asks for this network whenever it starts.
    world.places.push(place("diary-x1", [WALL], { kind: "container", part: "web", routed: true, home: WALL }));
    expect(await move(false)).toMatchObject({ state: "done", note: "shop is open to the other projects" });
    expect(on("diary-x1-web")).toEqual([WALL, SHARED]);
    // Also while the router is away.
    world.routers = [];
    expect(world.canStart("diary-x1-web")).toBe(true);
    expect((await readWalls()).map(({ state, joins }) => [state, joins])).toEqual([["open", false]]);
    world.routers = [{ id: "router", networks: [SHARED, WALL] }];
    expect(await move(false)).toMatchObject({ state: "done" });
    expect(await move(true)).toMatchObject({ state: "done" });
    expect(on("diary-x1-web")).toEqual([WALL]);
    expect((await readWalls()).map(({ state }) => state)).toEqual(["walled"]);
  });

  it("in one step where nobody else has to reach it", async () => {
    world.addProject("shop");
    world.add("shop", "application", "web", [SHARED]);
    world.add("shop", "redis", "never-started");
    await move(true);
    expect(steps().filter((call) => call.startsWith("switch"))).toEqual([`switch web-x1 ${WALL}`]);
    expect(world.belongs("redis", "never-started")).toEqual([[WALL], true]);
  });

  it("also with a stack that Docker Swarm runs: only Dokploy can move that", async () => {
    world.addProject("shop");
    world.add("shop", "application", "web", [SHARED]);
    const earlier = { deploymentId: "earlier", createdAt: "2026-01-01T10:00:00.000Z", status: "done" };
    world.add("shop", "compose", "farm", undefined, { sourceType: "raw", composeType: "stack", composeFile: FILE, domains: [{ serviceName: "web" }], deployments: [earlier] });
    world.places.push(place("farm-x1", [SHARED], { part: "web" }), place("farm-x1", ["farm-x1_default"], { part: "db" }));
    // Nothing leaves before the stack has really arrived, and that takes a while after Dokploy's answer.
    const alone: string[] = [];
    world.watch = () => { if (!world.meet("web-x1", "farm-x1-web")) alone.push(world.calls.at(-1)!); };
    expect(await move(true)).toMatchObject({ state: "done" });
    expect(alone).toEqual([]);
    expect(on("farm-x1-web")).toEqual(["switchyard-stack-farm", WALL]);
    expect(steps().filter((call) => call.startsWith("compose"))).toHaveLength(2);
    expect(own.arrived).toEqual(["farm-x1-web", "farm-x1-db", "farm-x1-web", "farm-x1-db"]);
  });

  it("says so when such a stack doesn't start in its new place", async () => {
    world.addProject("shop");
    world.add("shop", "compose", "farm", undefined, { sourceType: "raw", composeType: "stack", composeFile: FILE, domains: [{ serviceName: "web" }] });
    world.places.push(place("farm-x1", [SHARED], { part: "web" }));
    world.broken["farm-x1"] = "the update fails";
    expect((await move(true)).error).toContain("farm didn't start in its new place, so it is back in its old one.");
    world.watch = () => { world.places[0].running = false; };
    expect((await move(true)).error).toContain("farm didn't start in its new place. Other projects still reach farm. farm doesn't run right now.");
  });

  it("leaves a network alone that somebody chose in Dokploy", async () => {
    world.addProject("shop");
    world.networks.push(net("our-own"));
    world.rows.push({ networkId: "mine", name: "our-own" });
    world.add("shop", "application", "web", [SHARED, "our-own"], { networkIds: ["mine"], detachDokployNetwork: false });
    await move(true);
    expect(on("web-x1")).toEqual(["our-own", WALL]);
    expect(world.belongs("application", "web")).toEqual([["our-own", WALL], true]);
  });
});

describe("what somebody wrote down in Dokploy themselves", () => {
  it("holds behind the wall and after it: names that others know an app by, and networks chosen the older way", async () => {
    world.addProject("shop");
    world.networks.push(net("household"));
    const [named, mixed] = [[{ Target: SHARED, Aliases: ["shop-db"] }], [{ Target: "household" }, { Target: SHARED }]];
    world.add("shop", "postgres", "db", [SHARED], { networkSwarm: named });
    world.add("shop", "application", "web", ["household", SHARED], { networkSwarm: mixed });
    world.add("shop", "redis", "cache", [SHARED], { networkSwarm: [{ Target: SHARED, Aliases: [], DriverOpts: {} }] });
    world.add("shop", "application", "elsewhere", ["household"], { networkSwarm: [{ Target: "household" }] });
    const older = () => ["postgres:db", "application:web", "redis:cache", "application:elsewhere"].map((app) => world.saved[app].networkSwarm);
    const both: unknown[] = [];
    world.watch = () => { if (steps().at(-1) === `switch web-x1 household ${SHARED} ${WALL}`) both.push(older()[1]); };
    expect(await move(true)).toMatchObject({ state: "done" });
    // Dokploy follows this list and no other, so the next version would leave the wall if it still named the shared network.
    expect(older()).toEqual([[{ Target: WALL, Aliases: ["shop-db"] }], [{ Target: "household" }, { Target: WALL }], null, [{ Target: "household" }]]);
    expect(both).toEqual([[{ Target: "household" }, { Target: SHARED }, { Target: WALL }]]);
    expect(on("web-x1")).toEqual(["household", WALL]);
    expect(await move(false)).toMatchObject({ state: "done" });
    expect(older()).toEqual([named, mixed, null, [{ Target: "household" }]]);
  });

  it("also the switch that puts a part of a stack on the shared network", async () => {
    world.addProject("shop");
    const attached = [{ serviceName: "db", networkIds: [], detachDokployNetwork: false, attachDokployNetwork: true }];
    world.add("shop", "compose", "blog", undefined, { sourceType: "raw", composeFile: FILE, serviceNetworks: attached });
    world.places.push(place("blog-x1", ["blog-x1_default"], { kind: "container", part: "web" }), place("blog-x1", [SHARED, "blog-x1_default"], { kind: "container", part: "db" }));
    expect(await move(true)).toMatchObject({ state: "done" });
    const behind = [["web", ["switchyard-stack-blog"], true], ["db", ["switchyard-stack-blog", WALL], true]];
    expect(world.belongs("compose", "blog")).toEqual(behind);
    // Every start asks again where it belongs.
    await settle("compose", "blog", "wall");
    expect(world.belongs("compose", "blog")).toEqual(behind);
    expect(await move(false)).toMatchObject({ state: "done" });
    expect(world.saved["compose:blog"].serviceNetworks).toEqual(attached);
  });

  it("also a network of theirs that the file of a stack calls its own", async () => {
    world.addProject("shop");
    world.networks.push(net("household", { fit: false }));
    const composeFile = `${FILE}networks: { default: { external: true, name: household } }\n`;
    world.add("shop", "compose", "blog", undefined, { sourceType: "raw", composeFile, domains: [{ serviceName: "web" }] });
    world.places.push(place("blog-x1", [SHARED, "household"], { kind: "container", part: "web", routed: true }), place("blog-x1", ["household"], { kind: "container", part: "db" }));
    expect(await move(true)).toMatchObject({ state: "done" });
    // The part without a page is on it anyway, as long as nobody says anything else.
    expect(world.belongs("compose", "blog")).toEqual([["web", ["household", WALL], true]]);
    expect(on("blog-x1-web")).toEqual(["household", WALL]);
    // Without it, the part would start alone.
    world.rows = world.rows.filter(({ name }) => name !== "household");
    world.networks = world.networks.filter(({ name }) => name !== "household");
    await expect(settle("compose", "blog", "wall")).rejects.toThrow("The file of blog names the network household, which doesn't exist on this computer. Make it first, or take it out of the file, and try again.");
  });

  it("also that a stack keeps its parts off the internet", async () => {
    shop();
    world.saved["compose:blog"].composeFile = `${FILE}networks: { default: { internal: true } }\n`;
    await move(true);
    expect(world.calls.filter((call) => call.startsWith("network.create"))).toEqual([
      `network.create {"name":"${WALL}","driver":"overlay","attachable":true}`, `network.create {"name":"switchyard-stack-blog","driver":"overlay","attachable":true,"internal":true}`,
    ]);
  });
});

describe("an app that somebody took here from another project", () => {
  it("leaves the wall of its old one", async () => {
    world.addProject("shop");
    world.networks.push(net("switchyard-wall-other"));
    world.add("shop", "application", "web", ["switchyard-wall-other"]);
    world.add("shop", "postgres", "db", [WALL]);
    expect(await move(true)).toMatchObject({ state: "done" });
    expect(on("web-x1")).toEqual([WALL]);
  });

  it("leaves it also when it was made with it, and the router holds that network for it", async () => {
    const other = "switchyard-wall-other";
    world.addProject("shop");
    world.networks.push(net(other));
    world.rows.push({ networkId: "o", name: other });
    world.add("shop", "compose", "diary", undefined, { sourceType: "raw", composeFile: "services:\n  web: { image: x }\n", domains: [{ serviceName: "web" }] });
    world.places.push(place("diary-x1", [other], { kind: "container", part: "web", routed: true, home: other }), place("theirs-x1", [other]));
    expect(await move(true)).toMatchObject({ state: "done" });
    expect(on("diary-x1-web")).toEqual([WALL]);
    // Everybody else there may go.
    world.places = world.places.filter(({ id }) => id !== "theirs-x1");
    expect(world.canStart("diary-x1-web")).toBe(true);
  });
});

describe("before a move", () => {
  beforeEach(() => { shop(); own.services = []; world.places.find(({ id }) => id === "db-x1")!.pauses = true; });

  it("the owner hears what changes, what stands still, and how long it takes", async () => {
    expect(await planMove("shop", true)).toEqual({ name: "shop", loses: {}, lines: [
      "Its apps go on reaching each other, and their pages stay open to visitors.", "Apps in your other projects can't reach them anymore, and they can't reach those.",
      "db stands still for a few seconds.",
    ], time: "It takes about 40 seconds." });
    await move(true);
    expect(await planMove("shop", false)).toMatchObject({ lines: ["Apps in your other projects can reach its apps and saved data again.", "db stands still for a few seconds."], time: "It takes about 40 seconds." });
    // Everything is there already.
    expect((await planMove("shop", true)).time).toBe("It takes only a moment.");
  });

  it("and that a stack which Docker Swarm runs is away for longer", async () => {
    world.add("shop", "compose", "farm", undefined, { composeType: "stack" });
    world.places.push(place("farm-x1", [SHARED], { part: "web", pauses: true }), place("farm-x1", ["farm-x1_default"], { part: "db", pauses: true }));
    expect((await planMove("shop", true)).lines.slice(2)).toEqual(["db stands still for a few seconds.", "farm stands still for up to a minute."]);
  });

  it("and what gets lost: Docker makes a new copy of all but the parts of a stack", async () => {
    own.loses = {
      "application web-x1": { state: "something", places: ["/srv/orders.txt", "/app/data"] }, "database db-x1": { state: "unknown" },
      "compose blog-x1": { state: "something", places: ["/blog"] }, "compose farm-x1": { state: "something", places: ["/a", "/b", "/c"], more: 4 },
    };
    const web = "What web has saved in /srv/orders.txt and /app/data gets lost.";
    const db = "What db has saved outside of its storage gets lost. Switchyard couldn't find out whether there is something.";
    expect((await planMove("shop", true)).loses).toEqual({ "web-x1": web, "db-x1": db });
    await move(true);
    // They are there already, so nobody moves them.
    expect((await planMove("shop", true)).loses).toEqual({});
    expect((await planMove("shop", false)).loses).toEqual({ "web-x1": web, "db-x1": db });
    world.add("shop", "compose", "farm", undefined, { composeType: "stack" });
    world.places.push(place("farm-x1", [SHARED], { part: "web" }));
    expect((await planMove("shop", true)).loses).toEqual({ "farm-x1": "What farm has saved in /a, /b, /c and 4 more gets lost." });
  });

  it("and who will look for something in vain, on both sides of the wall", async () => {
    const service = (projectId: string, name: string, extra: object) => ({ projectId, projectName: projectId === "shop" ? "Shop" : "Office", name, appName: `${name}-x1`, env: null, ...extra });
    own.services = [
      service("shop", "web", { env: "MAIL=smtp://mail-x1:25" }), service("shop", "db", {}), service("office", "mail", {}),
      service("office", "reports", { env: "DATABASE_URL=postgres://u:p@db-x1/shop" }), service("office", "numbers", { composeFile: "services: { a: { environment: { DB: db-x1 } } }" }),
      service("office", "notes", { env: "NOTE=ask the db" }),
    ];
    expect((await planMove("shop", true)).lines.filter((line) => line.includes("uses"))).toEqual([
      "reports in Office uses db, and stops finding it.", "numbers in Office uses db, and stops finding it.", "web uses mail in Office, and stops finding it.",
    ]);
  });
});

describe("after a move", () => {
  const page = (name: string, extra: object = {}) => ({ id: name, projectId: "shop", name, appName: `${name}-x1`, env: null, domains: [{ host: `${name}.test` }], ...extra });
  beforeEach(() => {
    shop();
    own.waited = [];
    own.services = [page("web"), page("blog"), page("db", { domains: [] }), page("far", { serverId: "elsewhere" }), page("other", { projectId: "office" })];
  });
  /** This page breaks as soon as something moves. */
  const breaks = (...hosts: string[]) => { world.calls = []; own.pages = (host) => (hosts.includes(host) && steps().length ? { ok: false, words: "answers with an error (502)" } : { ok: true, words: "opens" }); };

  it("every page that opened before has to open again", async () => {
    breaks();
    expect(await move(true)).toMatchObject({ state: "done", note: "shop is walled off" });
    expect(own.waited).toEqual(["web.test 60000", "blog.test 60000"]);
    breaks("blog.test");
    const { state, error } = await move(false);
    expect([state, error]).toEqual(["failed", "shop is open to the other projects, but the page of blog doesn't open anymore: it answers with an error (502). Look at its log, or try to deploy it again."]);
    expect(own.written.at(-1)).toEqual({ title: "Took the wall around shop down", error });
    breaks("blog.test", "web.test");
    expect((await move(true)).error).toBe("shop is walled off, but the pages of web and blog don't open anymore. Look at their logs, or try to deploy them again.");
    expect(on("web-x1")).toEqual([WALL]);
  });

  it("but one that was broken already isn't the wall's doing", async () => {
    own.pages = (host) => ({ ok: host !== "web.test", words: "breaks off without an answer" });
    expect(await move(true)).toMatchObject({ state: "done" });
    expect(own.waited).toEqual(["blog.test 60000"]);
  });
});

describe("when something is in the way", () => {
  it("says what works and what doesn't, and goes on from there the next time", async () => {
    shop();
    world.broken[`switch db-x1`] = "sick";
    const failed = await move(true);
    expect(failed).toMatchObject({ state: "failed", error: [
      "The wall around shop isn't finished.", "db didn't start in its new place, so it is back in its old one.",
      "Other projects still reach web, blog and db.", "Everything that ran before still runs.", "Look at why db doesn't start, and then try again.",
    ].join(" ") });
    expect(own.written).toEqual([{ title: "Put a wall around shop", error: failed.error }]);
    // Nobody lost anybody: what asks is on both sides.
    expect([world.meet("web-x1", "db-x1"), world.meet("web-x1", "blog-x1-web"), world.meet("router", "web-x1")]).toEqual([true, true, true]);
    world.broken = {};
    world.calls = [];
    expect(await move(true)).toMatchObject({ state: "done" });
    // Being on both sides already, it only has to leave one.
    expect(steps().filter((call) => call.includes("web-x1") && call.startsWith("switch"))).toEqual([`switch web-x1 ${WALL}`]);
  });

  it("goes on although the router can't get into the network of another project", async () => {
    shop();
    world.networks.push(net("switchyard-wall-other"));
    world.broken["connect switchyard-wall-other router"] = "driver failed";
    expect(await move(true)).toMatchObject({ state: "done", note: "shop is walled off" });
    expect(on("web-x1")).toEqual([WALL]);
    // Its own is another matter: its pages would be gone.
    world = own.world = new Pretend();
    shop();
    world.broken[`connect ${WALL} router`] = "driver failed";
    expect(await move(true)).toMatchObject({ state: "failed" });
  });

  it("names what stopped", async () => {
    shop();
    world.watch = () => { if (steps().at(-1)?.startsWith(`disconnect ${SHARED}`)) { world.places.find(({ id }) => id === "blog-x1-web")!.running = false; world.broken["switch web-x1"] = "network gone"; } };
    const { error } = await move(true);
    expect(error).toContain("Other projects still reach web. They don't reach blog and db. blog doesn't run right now. You can try again at any time: what is done stays done.");
  });

  it("goes round again for an app that a push to its code put back meanwhile", async () => {
    shop();
    let pushed = false;
    world.watch = () => {
      if (pushed || steps().at(-1) !== `switch web-x1 ${WALL}`) return;
      pushed = true;
      world.places.find(({ id }) => id === "web-x1")!.networks = [SHARED];
    };
    expect(await move(true)).toMatchObject({ state: "done" });
    expect(pushed).toBe(true);
    expect(on("web-x1")).toEqual([WALL]);
  });

  it("waits for an update that is running, and gives up without a change if that takes too long", async () => {
    shop();
    Object.assign(world.saved["application:web"], { applicationStatus: "running", deployments: [{ status: "running" }] });
    expect(await move(true)).toMatchObject({ state: "failed", error: "web is still being updated. Nothing has changed yet. Try again when that is done." });
    expect(steps()).toEqual([]);
    expect(changesOf("network")).toEqual([]);
    // The list of updates starts with the first one there ever was.
    world.saved["application:web"].deployments = [{ createdAt: "2026-01-01T10:00:00.000Z", status: "done" }, { createdAt: "2026-01-02T10:00:00.000Z", status: "running" }];
    expect(await move(true)).toMatchObject({ state: "failed" });
    // Dokploy went on calling it busy after it was cut off.
    world.saved["application:web"].deployments = [{ createdAt: "2026-01-01T10:00:00.000Z", status: "running" }, { createdAt: "2026-01-02T10:00:00.000Z", status: "error" }];
    expect(await move(true)).toMatchObject({ state: "done" });
  });

  it("can be stopped, and says how far it got", async () => {
    shop();
    const job = await moveProject("shop", true, OWNER);
    world.watch = () => { if (steps().at(-1)?.startsWith("switch db")) stopJob(job.id); };
    await vi.runAllTimersAsync();
    expect(await jobEnd(job.id)).toMatchObject({ state: "stopped" });
    expect(own.written[0].error).toContain("The wall around shop isn't finished.");
    expect(on("db-x1")).toEqual([WALL]);
    expect(on("web-x1")).toEqual([SHARED, WALL]);
  });

  it.each([
    [`${FILE}networks: { switchyard-core: { external: true } }`, "names the network switchyard-core, which belongs to something else. Take it out of the file, and try again."],
    ["services: { web: {}, db: { networks: { default: { aliases: [ db, shop-db ] } } } }", "says that db is also called shop-db, and a wall would take that name away. Call the part itself that, and try again. Without a wall it works as it is."],
    ["services: { web: { networks: { dokploy-network: { aliases: [ a, b ] } } }, db: {} }", "says that web is also called a and b, and a wall would take these names away. Call the part itself that, and try again. Without a wall it works as it is."],
    ["services: { web: { networks: { default: { ipv4_address: 172.30.0.10 } } }, db: {} }", "gives web the address 172.30.0.10, and behind a wall it would get another one. Take the address out of the file, and try again. Without a wall it works as it is."],
  ])("tells why the file of a stack can't go along, before anything moves: %s", async (composeFile, why) => {
    shop();
    world.saved["compose:blog"].composeFile = composeFile;
    const before = structuredClone(world.places);
    expect((await move(true)).error).toBe(`Nothing has changed yet. The file of blog ${why}`);
    expect(world.places).toEqual(before);
    expect(own.settings.open).toEqual([]);
  });

  it("doesn't mind what isn't lost: order, and settings of networks that stay", async () => {
    shop();
    world.saved["compose:blog"].composeFile = "services: { web: { networks: { default: { priority: 10 }, front: { aliases: [ w ], ipv4_address: 10.1.0.9 } } }, db: { networks: { default: { aliases: [ db ] } } } }\nnetworks: { front: {} }\n";
    expect(await move(true)).toMatchObject({ state: "done" });
  });

  it("doesn't call a move untouched that has begun", async () => {
    shop();
    world.watch = () => { if (steps().at(-1) === `switch db-x1 ${WALL}`) world.projects[0].environments[0].applications = [{ ...(world.projects[0].environments[0].applications as object[])[0], applicationStatus: "running" }]; };
    Object.assign(world.saved["application:web"], { deployments: [{ status: "running" }] });
    const { error } = await move(true);
    expect(error).toContain("The wall around shop isn't finished. web is still being updated. Try again when that is done.");
    expect(error).not.toContain("Nothing has changed");
  });

  it("is one line in the list of what happened, also for an assistant", async () => {
    shop();
    own.group = {};
    await move(true);
    expect(own.written).toEqual([]);
    own.group = undefined;
  });

  it("isn't started twice, or for something that is gone", async () => {
    shop();
    const job = await moveProject("shop", true, OWNER);
    await expect(moveProject("shop", false, OWNER)).rejects.toThrow("The wall around this project is changing already.");
    await vi.runAllTimersAsync();
    await jobEnd(job.id);
    await expect(moveProject("nothing", true, OWNER)).rejects.toThrow("There is no such project anymore.");
  });
});

const changesOf = (word: string) => world.calls.filter((call) => call.startsWith(`${word}.`));
