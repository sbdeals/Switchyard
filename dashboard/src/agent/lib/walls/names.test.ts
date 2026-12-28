import { describe, expect, it } from "vitest";
import { isStackNetwork, isWall, ownerOf, stackNetworkOf, wallOf } from "./names";

/** What Docker accepts as the name of a network that spans services. */
const accepted = /^[a-zA-Z0-9]([\w-]*[a-zA-Z0-9])?$/;

describe("the name of a network", () => {
  // Dokploy's ids can have - and _ anywhere.
  it.each(["847Xn9RNRu6zSnsShQZlr", "9G3WtcdOxaEbL39XcDXz_", "EN6M4kFl-fXpknouf3nl-", "_-", "a-0", "a_00", "a0", "0", "-0-"])("is one that Docker accepts, and leads back to %s", (id) => {
    for (const name of [wallOf(id), stackNetworkOf(id)]) {
      expect(name).toMatch(accepted);
      expect(ownerOf(name)).toBe(id);
    }
    expect([isWall(wallOf(id)), isStackNetwork(stackNetworkOf(id)), isWall(stackNetworkOf(id))]).toEqual([true, true, false]);
  });

  it("shows whose it is, and says nothing about others", () => {
    expect(wallOf("847Xn9RNRu6zSnsShQZlr")).toBe("switchyard-wall-847Xn9RNRu6zSnsShQZlr");
    expect(ownerOf("switchyard-core")).toBeNull();
  });
});
