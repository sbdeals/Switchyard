import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const fake = vi.hoisted(() => ({
  /** The list of whoever has to be woken, or null: there is none. */
  list: null as string | null,
  /** What Docker says to waking one of them. */
  wake: {} as Record<string, { statusCode: number; message: string } | undefined>,
  did: [] as string[],
}));
vi.mock("dockerode", () => ({
  default: class {
    getContainer(name: string) {
      return {
        inspect: async () => {
          if (fake.list === null) throw Object.assign(new Error("no such container"), { statusCode: 404 });
          return { Config: { Labels: { "switchyard.wakes": fake.list } } };
        },
        unpause: async () => {
          const refused = fake.wake[name];
          if (refused) throw Object.assign(new Error(refused.message), refused);
          fake.did.push(`woke ${name}`);
        },
        remove: async () => { fake.did.push(`removed ${name}`); },
      };
    }
  },
}));
import { isHeld, STORAGE_KEEPER, wakeFrozen } from "./wake";

beforeEach(() => Object.assign(fake, { list: null, wake: {}, did: [] }));

describe("whoever was frozen for a copy", () => {
  it("nobody, if there is no list", async () => {
    expect(await wakeFrozen()).toBe("nothing");
    expect(fake.did).toEqual([]);
  });

  it("goes on, and then the list is gone", async () => {
    fake.list = " frozen:aaa frozen:bbb ";
    expect(await wakeFrozen()).toBe("woken");
    expect(fake.did).toEqual(["woke aaa", "woke bbb", "removed switchyard-backup-copy"]);
  });

  it("and so does one that was getting storage", async () => {
    fake.list = "frozen:aaa";
    expect(await wakeFrozen(STORAGE_KEEPER)).toBe("woken");
    expect(fake.did).toEqual(["woke aaa", "removed switchyard-storage-copy"]);
  });

  it("may be gone or awake already", async () => {
    fake.list = "frozen:aaa frozen:bbb frozen:ccc";
    fake.wake = { aaa: { statusCode: 404, message: "no such container" }, bbb: { statusCode: 500, message: "Container bbb is not paused" } };
    expect(await wakeFrozen()).toBe("woken");
    expect(fake.did).toEqual(["woke ccc", "removed switchyard-backup-copy"]);
  });

  it("stays on the list if Docker can't wake it, so that it is tried again", async () => {
    fake.list = "frozen:aaa frozen:bbb";
    fake.wake = { aaa: { statusCode: 500, message: "cannot reach the shim" } };
    await expect(wakeFrozen()).rejects.toThrow("cannot reach the shim");
    expect(fake.did).toEqual(["woke bbb"]);
  });

  it("isn't touched if files were about to change places: only the program can finish that", async () => {
    fake.list = "frozen:aaa service:shop=1 beside:shop-data";
    expect(await wakeFrozen()).toBe("unfinished");
    expect(fake.did).toEqual([]);
  });
});

it("knows who has to stay off while files change places", async () => {
  expect(await isHeld("0123456789abcdef")).toBe(false);
  fake.list = "frozen:aaaaaaaaaaaa stopped:0123456789abcdef=on-failure:5 beside:switchyard-assistant-data";
  expect(await isHeld("0123456789abcdef")).toBe(true);
  expect(await isHeld("aaaaaaaaaaaa0000")).toBe(false);
});
