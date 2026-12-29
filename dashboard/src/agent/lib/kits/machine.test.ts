import { beforeEach, describe, expect, it, vi } from "vitest";

const now = vi.hoisted(() => ({ system: "Debian GNU/Linux 13", disk: 100, memory: 8, images: new Set<string>() }));
vi.mock("server-only", () => ({}));
vi.mock("node:fs/promises", async (original) => ({ ...await original<object>(), statfs: async () => ({ bavail: now.disk, bsize: 1024 ** 3 }) }));
vi.mock("node:os", async (original) => ({ ...await original<object>(), freemem: () => now.memory * 1024 ** 3 }));
vi.mock("dockerode", () => ({ default: class {
  info = async () => { if (!now.system) throw new Error("no Docker"); return { OperatingSystem: now.system }; };
  getVolume = (name: string) => ({ inspect: async () => { if (name !== "switchyard-films-config") throw Object.assign(new Error("no such volume"), { statusCode: 404 }); return {}; } });
  getContainer = () => ({ inspect: async () => ({ NetworkSettings: { Networks: { "switchyard-wall-1": {}, "jellyfin-abc_default": {} } } }) });
} }));
vi.mock("../containers", () => ({ hasImage: async (image: string) => now.images.has(image) }));

import { KITS, type KitId, type PartId } from "./catalogue";
import { hasData, isDesktop, networksOf, roomFor } from "./machine";
import { inGb, roomWords } from "./room";

beforeEach(() => {
  Object.assign(now, { system: "Debian GNU/Linux 13", disk: 100, memory: 8, images: new Set() });
  (globalThis as { __switchyardKitDesktop?: unknown }).__switchyardKitDesktop = undefined;
});

const words = async (kit: KitId, parts: readonly PartId[] = KITS[kit].parts) => roomWords(await roomFor(kit, parts), parts);

describe("room for a kit", () => {
  it("keeps its OrbStack detection separate from the backup location check", async () => {
    now.system = "OrbStack";
    const { onDockerDesktop } = await import("../backup/place");
    expect(await isDesktop()).toBe(true);
    expect(await onDockerDesktop()).toBe(false);
  });

  it("says what each part takes, and nothing more when there is enough", async () => {
    const { needs, possible } = await roomFor("home");
    expect(Object.entries(needs).map(([part, { disk, memory }]) => [part, inGb(disk), Math.round(memory / 1024 ** 2)])).toEqual([["films", "2.5 GB", 440], ["lights", "3.7 GB", 440]]);
    expect(possible).toBe(true);
    expect(await words("home")).toEqual({ problem: "", warning: "" });
  });

  it("says before what a Mac or Windows computer can't do", async () => {
    now.system = "Docker Desktop";
    expect((await words("home")).problem).toMatch(/Mac or Windows/);
    expect((await words("office")).problem).toBe("");
  });

  it("doesn't fill the disk", async () => {
    now.disk = 6;
    expect((await words("home")).problem).toBe("This needs 6.2 GB of disk space, and 1 GB more has to stay free. Only 6.0 GB are free now. Make room first, or leave a part out.");
    expect((await words("home", ["films"])).problem).toBe("");
    // What was fetched before doesn't have to be fetched again.
    now.images.add("jellyfin/jellyfin:12.4").add("ghcr.io/home-assistant/home-assistant:2026.12.3");
    expect((await words("home")).problem).toBe("");
    now.disk = 0.4;
    expect((await words("office")).problem).toBe("This needs 4.2 GB of disk space, and 1 GB more has to stay free. Only 0.4 GB are free now. Make room first.");
    expect((await words("home", ["films"])).problem).toBe("Only 0.4 GB of disk space are free, and 1 GB has to stay free. Make room first.");
  });

  it("warns about too little memory, and doesn't guess when Docker says nothing", async () => {
    now.memory = 0.5;
    now.system = "";
    expect(await words("office")).toEqual({ problem: "", warning: "Only 0.5 GB of memory are free. It will work, but other apps may become slow." });
  });

  it("finds what an earlier one left, and the app's own network first", async () => {
    expect([await hasData("films"), await hasData("papers")]).toEqual([true, false]);
    expect(await networksOf("x")).toEqual(["jellyfin-abc_default", "switchyard-wall-1"]);
  });
});
