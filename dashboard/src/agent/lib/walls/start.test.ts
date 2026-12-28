import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { World } from "./pretend";

vi.mock("server-only", () => ({}));
const own = vi.hoisted(() => ({
  world: undefined as unknown as World, cleanup: true, container: { id: "me", image: "x" } as object | null, free: [0], onStart: () => {}, dockerEnds: () => {}, open: [] as string[],
  removeUnused: vi.fn<(limit: number) => Promise<number>>(async () => 0), clearLeftovers: vi.fn(async () => {}),
  startAgain: vi.fn<(makeReady: (ids: string[]) => Promise<void>) => Promise<void>>(async () => {}), recordActivity: vi.fn(), keepEveryChange: vi.fn(),
  bePatient: vi.fn(async () => false), endSpareCopies: vi.fn(async () => [] as string[]),
}));
vi.mock("node:fs/promises", async (original) => ({ ...await original<object>(), statfs: async () => ({ bavail: own.free.length > 1 ? own.free.shift() : own.free[0], bsize: 1 }) }));
vi.mock("../containers", () => ({ ownContainer: async () => own.container }));
vi.mock("../leftovers", () => ({ clearLeftovers: own.clearLeftovers }));
vi.mock("../core/activity", () => ({ recordActivity: own.recordActivity }));
vi.mock("../core/actor", () => ({ SYSTEM: { kind: "system", name: "Switchyard" } }));
vi.mock("../core/settings", () => ({ getSettings: () => ({ open: own.open }) }));
vi.mock("../dokploy", () => ({
  keepEveryChange: own.keepEveryChange, hasSystemCredentials: () => true, withSystemSession: (work: () => unknown) => work(),
  quietly: async (path: string, init?: { body?: { enableDockerCleanup?: boolean } }) => {
    if (path === "settings.getWebServerSettings") return { enableDockerCleanup: own.cleanup };
    if (path === "settings.updateDockerCleanup") { own.cleanup = init!.body!.enableDockerCleanup!; return true; }
    return own.world.dokploy(path, init);
  },
}));
vi.mock("../gateway/workspace", () => ({
  systemWorkspace: async () => ({ services: [{ id: "orders", name: "orders", appName: "orders-x1" }] }),
  targetOf: ({ id, name }: { id: string; name: string }) => ({ kind: "application", id, name }),
}));
vi.mock("./keeper", () => ({ keeper: "the keeper", own: (work: () => unknown) => work() }));
vi.mock("./docker", () => ({
  look: () => own.world.look(), dockerNetworks: () => own.world.dockerNetworks(), removeUnused: own.removeUnused, startAgain: own.startAgain, bePatient: own.bePatient, endSpareCopies: own.endSpareCopies,
  connect: (network: string, id: string) => own.world.connect(network, id), disconnect: (network: string, id: string) => own.world.disconnect(network, id),
  watchStarts: (onStart: () => void) => new Promise<void>((end) => { own.onStart = onStart; own.dockerEnds = end; }),
}));

import { World as Pretend, net, place } from "./pretend";
import { startWalls } from "./start";

const WALL = "switchyard-wall-shop";
const MINUTE = 60_000;
let world: World;
const router = () => world.routers[0].networks;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  world = own.world = new Pretend();
  Object.assign(own, { cleanup: true, container: { id: "me" }, free: [0], open: [] });
  world.addProject("shop");
  world.networks.push(net(WALL));
  world.rows.push({ networkId: "w", name: WALL });
});
afterEach(() => { vi.clearAllTimers(); });

describe("while nobody is looking", () => {
  it("the router goes back to its walls: at the start, when it is made again, and when Docker starts again", async () => {
    startWalls();
    expect(own.keepEveryChange).toHaveBeenCalledWith("the keeper");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(router()).toEqual(["dokploy-network", WALL]);
    world.routers = [{ id: "made-again", networks: ["dokploy-network"] }];
    own.onStart();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(router()).toContain(WALL);
    world.routers = [{ id: "after-docker", networks: ["dokploy-network"] }];
    own.dockerEnds();
    await vi.advanceTimersByTimeAsync(6_500);
    expect(router()).toContain(WALL);
    // Nobody says so when it is taken off by hand.
    world.routers[0].networks = ["dokploy-network"];
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(router()).toContain(WALL);
  });

  it("what Docker gave up on is looked for several times after a start, because it gives up on one thing after the other", async () => {
    startWalls();
    const looks = async (ms: number) => { own.startAgain.mockClear(); await vi.advanceTimersByTimeAsync(ms); return own.startAgain.mock.calls.length; };
    expect([await looks(2_000), await looks(30_000), await looks(2 * MINUTE), await looks(2 * MINUTE)]).toEqual([1, 1, 1, 0]);
    own.dockerEnds();
    expect([await looks(7_000), await looks(30_000), await looks(2 * MINUTE)]).toEqual([1, 1, 1]);
  });

  it("what is to start again finds the networks that it was made with, also those that Docker lost", async () => {
    const [moved, lost] = ["switchyard-wall-other", "switchyard-stack-blog"];
    world.networks.push(net("blog-x1_default", { fit: false }));
    world.places.push(
      // Its stack was put online behind the wall of another project.
      place("diary-x1", [WALL], { kind: "container", part: "web", running: false, home: moved }),
      place("blog-x1", [lost, "blog-x1_default", "somebodys"], { kind: "container", part: "db", running: false, home: lost, lost: [lost, "blog-x1_default", "somebodys"] }),
      place("off-x1", [], { kind: "container", part: "web", running: false, home: "switchyard-wall-off" }),
    );
    own.startAgain.mockImplementationOnce(async (makeReady) => {
      expect(world.canStart("diary-x1-web")).toBe(false);
      await makeReady(["diary-x1-web", "blog-x1-db"]);
      expect(world.canStart("diary-x1-web")).toBe(true);
    });
    startWalls();
    await vi.advanceTimersByTimeAsync(1_500);
    // Nobody but its maker can make the other one again, and nobody asked for the third.
    expect(world.calls.filter((call) => /^(network|disconnect|connect)/.test(call))).toEqual([
      `network.create {"name":"${moved}","driver":"overlay","attachable":true}`, `network.create {"name":"${lost}","driver":"overlay","attachable":true}`,
      `connect ${WALL} router`, `connect ${moved} router`, `connect ${lost} router`,
      `disconnect ${lost} blog-x1-db`, `connect ${lost} blog-x1-db`, "disconnect blog-x1_default blog-x1-db", "connect blog-x1_default blog-x1-db",
    ]);
  });

  it("the nightly clean-up of Dokploy is off, and stays off", async () => {
    startWalls();
    await vi.advanceTimersByTimeAsync(10);
    expect(own.cleanup).toBe(false);
    expect(own.recordActivity).toHaveBeenCalledTimes(1);
    own.cleanup = true;
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(own.cleanup).toBe(false);
  });

  it("a computer that is only busy isn't taken for dead, and Activity says that this was changed", async () => {
    own.cleanup = false;
    own.bePatient.mockRejectedValueOnce(new Error("Docker doesn't answer")).mockResolvedValueOnce(true);
    startWalls();
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(own.recordActivity).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(7 * MINUTE);
    expect(own.bePatient).toHaveBeenCalledTimes(3);
    expect(own.recordActivity.mock.calls.map(([{ title }]) => title)).toEqual(["Apps go on running now when this computer is very busy"]);
  });

  it("an app that Docker left running twice runs once again, and Activity says so", async () => {
    own.cleanup = false;
    own.endSpareCopies.mockResolvedValueOnce(["orders-x1", "somebodys"]);
    startWalls();
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(own.recordActivity.mock.calls.map(([{ title, target }]) => [title, target])).toEqual([
      ["Ended a second copy of orders", { kind: "application", id: "orders", name: "orders" }], ["Ended a second copy of somebodys", null],
    ]);
  });

  it("only networks go that nothing asks for any more, and only at the second look", async () => {
    for (const name of ["switchyard-wall-gone", "switchyard-stack-gone", "switchyard-stack-out", "switchyard-stack-in", "switchyard-wall-stopped", "our-own"]) {
      world.networks.push(net(name));
      world.rows.push({ networkId: `id:${name}`, name });
    }
    world.add("shop", "compose", "out", undefined, { serviceNetworks: [] });
    world.add("shop", "compose", "in", undefined, { serviceNetworks: [{ serviceName: "web", networkIds: ["id:switchyard-stack-in"] }] });
    world.places.push(place("left-behind", ["switchyard-wall-stopped"], { running: false }));
    startWalls();
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(world.rows).toHaveLength(7);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(world.rows.map(({ name }) => name)).toEqual([WALL, "switchyard-stack-in", "switchyard-wall-stopped", "our-own"]);
  });

  it("and the one of a wall that is down goes when nothing was made with it anymore", async () => {
    own.open = ["shop"];
    world.places.push(place("diary-x1", ["dokploy-network"], { kind: "container", part: "web", running: false, home: WALL }));
    startWalls();
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    expect(world.rows.map(({ name }) => name)).toEqual([WALL]);
    expect(router()).toContain(WALL);
    // Deployed again, in the open.
    world.places[0].home = "diary-x1_default";
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(world.rows).toEqual([]);
    expect(router()).toEqual(["dokploy-network"]);
  });

  it("says once a day what it freed, and nothing when that was nothing", async () => {
    own.cleanup = false;
    own.free = [1_000_000_000, 2_250_000_000];
    own.removeUnused.mockResolvedValue(3);
    startWalls();
    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    expect(own.removeUnused).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(own.recordActivity.mock.calls.map(([{ title }]) => title)).toEqual(["Freed 1.3 GB on the disk"]);
    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
    expect(own.removeUnused).toHaveBeenCalledTimes(2);
    expect(own.recordActivity).toHaveBeenCalledTimes(1);
  });

  it("nothing is cleared away by a server that somebody runs to develop Switchyard", async () => {
    own.container = null;
    startWalls();
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    expect(own.removeUnused).not.toHaveBeenCalled();
    // What it has kept of apps itself is only its own.
    expect(own.clearLeftovers).toHaveBeenCalledTimes(1);
  });

  it("what is left of deleted apps goes once a day, whatever else there was to clear away", async () => {
    own.removeUnused.mockRejectedValue(new Error("Docker doesn't answer"));
    startWalls();
    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    expect(own.clearLeftovers).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * MINUTE + 24 * 60 * MINUTE);
    expect(own.clearLeftovers).toHaveBeenCalledTimes(2);
  });
});
