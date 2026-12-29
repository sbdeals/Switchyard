import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { beingPutBack, holding, refuseWhilePutBack } from "./hold";

const shop = { appName: "shop", name: "Shop" };
const blog = { appName: "blog", name: "Blog" };

describe("what is being put back", () => {
  it("nobody touches, and everything else goes on", async () => {
    await holding(["shop"], async () => {
      expect(() => refuseWhilePutBack(shop)).toThrow("“Shop” is being put back from a copy right now. Try again when that is done.");
      expect(() => refuseWhilePutBack(blog, shop)).toThrow("“Shop” is being put back");
      expect(() => refuseWhilePutBack(blog)).not.toThrow();
      expect(() => refuseWhilePutBack()).not.toThrow();
    });
    expect(beingPutBack()).toBeNull();
    expect(() => refuseWhilePutBack(shop)).not.toThrow();
  });

  it("can be everything", async () => {
    await holding([], async () => {
      expect(() => refuseWhilePutBack(blog)).toThrow("Everything is being put back from a copy right now. Try again when that is done.");
      expect(() => refuseWhilePutBack()).toThrow("Everything is being put back");
    });
  });

  it("is free again when it didn't work", async () => {
    await expect(holding(["shop"], async () => { throw new Error("no room"); })).rejects.toThrow("no room");
    expect(beingPutBack()).toBeNull();
  });
});
