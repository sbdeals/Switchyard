import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Look, Place } from "./docker";

vi.mock("server-only", () => ({}));
const docker = vi.hoisted(() => ({ connect: vi.fn(async () => {}), disconnect: vi.fn(async () => {}), look: vi.fn() }));
vi.mock("./docker", () => docker);
import { connectRouter, routesOf } from "./router";

const net = (name: string, extra = {}) => ({ id: name, name, fit: true, stack: null, ...extra });
const place = (extra: Partial<Place>): Place => ({ appName: "x", part: null, kind: "container", id: "x", networks: [], home: "", lost: [], running: true, pauses: false, doors: [], free: null, routed: false, ...extra });
const now = (extra: Partial<Look> = {}): Look => ({ networks: [], places: [], routers: [{ id: "router", networks: ["dokploy-network"] }], ...extra });

beforeEach(() => vi.clearAllMocks());

describe("the router", () => {
  it("goes back to every wall after it was made again", async () => {
    await connectRouter(now({ networks: [net("dokploy-network"), net("switchyard-wall-p"), net("switchyard-stack-c"), net("something-else")] }));
    expect(docker.connect.mock.calls).toEqual([["switchyard-wall-p", "router"], ["switchyard-stack-c", "router"]]);
  });

  it("reaches the other walls when it can't join one of them, and says what was wrong", async () => {
    docker.connect.mockRejectedValueOnce(new Error("no address left"));
    await expect(connectRouter(now({ networks: [net("switchyard-wall-a"), net("switchyard-wall-b")] }))).rejects.toThrow("no address left");
    expect(docker.connect).toHaveBeenLastCalledWith("switchyard-wall-b", "router");
  });

  it("doesn't mind that a network went away while it looked: nobody needs it any more", async () => {
    docker.connect.mockRejectedValueOnce(new Error("(HTTP code 500) server error - Could not attach to network switchyard-wall-a: rpc error: code = NotFound desc = network switchyard-wall-a not found"));
    await connectRouter(now({ networks: [net("switchyard-wall-a"), net("switchyard-wall-b")] }));
    expect(docker.connect).toHaveBeenLastCalledWith("switchyard-wall-b", "router");
  });

  it("only fails for the networks that somebody asked about, and tries the others all the same", async () => {
    const seen = now({ networks: [net("switchyard-wall-a"), net("switchyard-wall-b")] });
    docker.connect.mockRejectedValueOnce(new Error("no address left"));
    await connectRouter(seen, new Set(["switchyard-wall-b"]));
    expect(docker.connect.mock.calls.map(([name]) => name)).toEqual(["switchyard-wall-a", "switchyard-wall-b"]);
    docker.connect.mockRejectedValueOnce(new Error("network switchyard-wall-a not found"));
    await expect(connectRouter(seen, new Set(["switchyard-wall-a"]))).rejects.toThrow("not found");
  });

  it("isn't touched where everything is right", async () => {
    await connectRouter(now({ networks: [net("switchyard-wall-p")], routers: [{ id: "router", networks: ["dokploy-network", "switchyard-wall-p"] }] }));
    expect(docker.connect).not.toHaveBeenCalled();
    expect(docker.disconnect).not.toHaveBeenCalled();
  });

  it("stands wherever a page is served that isn't on the shared network, because it may pick any of them", () => {
    const seen = now({
      networks: [net("shop_back", { fit: false, stack: "shop" }), net("old_default", { fit: false, stack: "old" })],
      places: [
        place({ routed: true, networks: ["switchyard-wall-p", "shop_back"] }), place({ routed: true, networks: ["dokploy-network", "old_default"] }),
        place({ routed: false, networks: ["closed_default"] }), place({ routed: true, running: false, networks: ["ended_default"] }),
        place({ routed: true, networks: ["host"] }), place({ routed: true, networks: ["none"] }),
      ],
    });
    expect(routesOf(seen).needed).toEqual(["switchyard-wall-p", "shop_back"]);
  });

  it("leaves the network of a stack where nothing is any more, but not one that somebody else gave it", () => {
    const seen = now({
      networks: [net("gone_default", { stack: "gone" }), net("used_default", { stack: "used" }), net("shop-isolated")],
      places: [place({ networks: ["used_default"] })],
      routers: [{ id: "router", networks: ["gone_default", "used_default", "shop-isolated"] }],
    });
    expect(routesOf(seen).idle).toEqual(["gone_default"]);
  });
});
