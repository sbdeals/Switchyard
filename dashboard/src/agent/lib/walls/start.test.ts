import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { World } from "./pretend";

vi.mock("server-only", () => ({}));
const own = vi.hoisted(() => ({
  world: undefined as unknown as World, onStart: () => {}, dockerEnds: () => {}, open: [] as string[],
  keepEveryChange: vi.fn(), hostChange: vi.fn(async () => {}),
}));
vi.mock("../leftovers", () => ({ clearLeftovers: own.hostChange }));
vi.mock("./tidy", () => ({ stopNightlyCleanUp: own.hostChange, tidy: own.hostChange }));
vi.mock("./image-rules", () => ({ keepOut: own.hostChange, tellApps: own.hostChange }));
vi.mock("../core/settings", () => ({ getSettings: () => ({ open: own.open }) }));
vi.mock("../dokploy", () => ({
  keepEveryChange: own.keepEveryChange, hasSystemCredentials: () => true, withSystemSession: (work: () => unknown) => work(),
  quietly: (path: string, init?: { method?: string; body?: unknown }) => own.world.dokploy(path, init),
}));
vi.mock("./keeper", () => ({ keeper: "the keeper", own: (work: () => unknown) => work() }));
vi.mock("./docker", () => ({
  look: () => own.world.look(), dockerNetworks: () => own.world.dockerNetworks(),
  removeUnused: own.hostChange, startAgain: own.hostChange, bePatient: own.hostChange, endSpareCopies: own.hostChange,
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
  own.open = [];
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

  it("limits startup, Docker reconnects and daily checks to Switchyard project networks", async () => {
    world.networks.push(net("external"), net("other_default", { stack: "other" }));
    world.routers[0].networks.push("other_default");
    world.places.push(place("third-party", ["external"], { routed: true }));
    startWalls();
    await vi.advanceTimersByTimeAsync(2_000);
    own.dockerEnds();
    await vi.advanceTimersByTimeAsync((24 * 60 + 12) * MINUTE);
    expect(own.hostChange).not.toHaveBeenCalled();
    expect(world.calls).toEqual([`connect ${WALL} router`]);
    expect(router()).toEqual(["dokploy-network", "other_default", WALL]);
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
});
