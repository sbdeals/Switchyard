import { describe, expect, it } from "vitest";
import { MODELS, needsOf, optionsFor, slowHere } from "./catalog";
import type { Machine } from "./machine";

const GB = 1024 ** 3;
const pc = (over: Partial<Machine> = {}): Machine => ({ total: 16 * GB, free: 9 * GB, inside: false, disk: 100 * GB, processors: 4, card: null, ...over });
const pick = (machine: Machine, installed: string[] = []) => optionsFor(machine, installed);
const one = (machine: Machine, id: string, installed: string[] = []) => pick(machine, installed).find((option) => option.id === id)!;
const recommended = (machine: Machine) => pick(machine).filter((option) => option.recommended).map(({ id }) => id);

describe("what a model needs", () => {
  it("is what was measured, or worked out from the file and rounded up", () => {
    const granite = MODELS.find(({ id }) => id === "granite4:tiny-h")!;
    expect(needsOf(granite) / 1024 ** 2).toBeCloseTo(4574, 0);
    const unmeasured = MODELS.find(({ measured }) => !measured)!;
    expect(needsOf(unmeasured)).toBeGreaterThan(unmeasured.bytes * 1.05);
  });
});

describe("what fits", () => {
  it("leaves room for the owner's apps", () => {
    expect(one(pc({ free: 7 * GB }), "granite4:tiny-h")).toMatchObject({ fits: "well", why: expect.stringMatching(/^Fits/) });
    expect(one(pc({ free: 5.5 * GB }), "granite4:tiny-h")).toMatchObject({ fits: "tight", why: expect.stringMatching(/^Just fits.*short of memory/) });
    expect(one(pc({ free: 4.7 * GB }), "granite4:tiny-h")).toMatchObject({ fits: "no", why: expect.stringMatching(/Right now 4\.7 GB are free/) });
  });

  it("tells a computer that is too small from one that is busy", () => {
    expect(one(pc({ total: 4 * GB, free: 2 * GB }), "granite4:tiny-h").why).toMatch(/This computer has 4 GB/);
  });

  it("says honestly what will be slow", () => {
    const big = pc({ total: 64 * GB, free: 50 * GB });
    expect(one(big, "granite4:tiny-h").why).not.toMatch(/slow/);
    expect(one(big, "gemma4:12b-it-qat")).toMatchObject({ fits: "well", why: expect.stringMatching(/slow here/) });
    expect(slowHere(MODELS.find(({ id }) => id === "lfm3:1.7b")!, pc())).toBe(false);
    expect(slowHere(MODELS.find(({ id }) => id === "lfm3:1.7b")!, pc({ processors: 2 }))).toBe(true);
  });

  it("looks at the graphics card first, and only believes in memory it knows of", () => {
    const card = (memory: number | null) => pc({ free: 3 * GB, card: { name: "NVIDIA GeForce", memory, kind: "nvidia", usable: true } });
    expect(one(card(12 * GB), "qwen3.5:9b-q4_K_M")).toMatchObject({ fits: "well", why: expect.stringMatching(/graphics card/) });
    expect(one(card(8 * GB), "qwen3.5:9b-q4_K_M").fits).toBe("no");
    expect(one(card(null), "qwen3.5:9b-q4_K_M").fits).toBe("no");
    expect(one(pc({ free: 3 * GB, card: { name: "NVIDIA GeForce", memory: 12 * GB, kind: "nvidia", usable: false } }), "qwen3.5:9b-q4_K_M").fits, "Docker can't hand it over").toBe("no");
  });

  it("says that it can't know on a Mac, unless somebody told it the size", () => {
    const mac = (total: number | null) => pc({ inside: true, free: null, disk: null, total, card: undefined });
    expect(one(mac(null), "granite4:tiny-h").why).toMatch(/can't be seen/);
    expect(one(mac(null), "granite4:tiny-h").fits).toBeUndefined();
    expect(one(mac(16 * GB), "granite4:tiny-h")).toMatchObject({ fits: "well", why: expect.stringMatching(/Should fit/) });
    expect(one(mac(8 * GB), "granite4:tiny-h").fits).toBe("tight");
    expect(one(mac(16 * GB), "qwen3.8:27b").fits).toBe("no");
  });

  it("needs a place on the disk as well, unless it is there already", () => {
    const full = pc({ disk: 3 * GB });
    expect(one(full, "granite4:tiny-h")).toMatchObject({ fits: "no", why: expect.stringMatching(/disk/) });
    expect(one(full, "granite4:tiny-h", ["granite4:tiny-h"])).toMatchObject({ fits: "well", installed: true });
  });
});

describe("what is offered first", () => {
  it("is the one that did best and fits well", () => {
    expect(recommended(pc())).toEqual(["granite4:tiny-h"]);
    expect(recommended(pc({ total: 8 * GB, free: 4 * GB }))).toEqual(["lfm3:1.7b"]);
    expect(recommended(pc({ total: 64 * GB, free: 50 * GB }))).toEqual(["granite4:tiny-h"]);
    expect(recommended(pc({ card: { name: "", memory: 24 * GB, kind: "nvidia", usable: true } }))).toEqual(["qwen3.8:27b"]);
    expect(recommended(pc({ card: { name: "", memory: 8 * GB, kind: "nvidia", usable: true } }))).toEqual(["granite4:tiny-h"]);
  });

  it("falls back to one that just fits, and to none at all", () => {
    expect(recommended(pc({ total: 8 * GB, free: 2.6 * GB }))).toEqual(["lfm3:1.7b"]);
    expect(recommended(pc({ total: 4 * GB, free: 1 * GB }))).toEqual([]);
  });

  it("is a careful choice while the memory can't be seen", () => {
    expect(recommended(pc({ inside: true, free: null, total: null, disk: null, card: undefined }))).toEqual(["lfm3:1.7b"]);
    expect(recommended(pc({ inside: true, free: null, total: 16 * GB, disk: null, card: undefined }))).toEqual(["granite4:tiny-h"]);
  });

  it("comes first in the list, and what doesn't fit comes last", () => {
    const list = pick(pc({ total: 8 * GB, free: 4 * GB }));
    expect(list[0].id).toBe("lfm3:1.7b");
    const fits = list.map((option) => option.fits);
    expect(fits.lastIndexOf("well")).toBeLessThan(fits.indexOf("no"));
  });
});
