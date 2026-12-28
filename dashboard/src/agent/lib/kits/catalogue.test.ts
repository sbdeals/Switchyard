import { readFileSync } from "node:fs";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";
import { fileOf, isKit, isPart, KITS, PARTS, type PartId } from "./catalogue";

type File = { services: Record<string, { image: string; ports?: unknown; mem_limit: string; restart: string }>; volumes: Record<string, { name: string }> };
const parts = Object.keys(PARTS) as PartId[];

describe("the apps of the kits", () => {
  it.each(parts)("%s: the file fits what is said about it", (part) => {
    const file = load(fileOf(part)) as File;
    const about = PARTS[part];
    expect(Object.keys(file.services)[0]).toBe(about.service);
    expect(Object.values(file.services).map(({ image }) => image)).toEqual(about.images.map(({ image }) => image));
    expect(Object.values(file.volumes).map(({ name }) => name)).toEqual(about.volumes);
    const most = Object.values(file.services).reduce((sum, { mem_limit: limit }) => sum + parseInt(limit) * (limit.endsWith("g") ? 1024 : 1), 0);
    expect(most).toBe(about.mostMb);
  });

  it.each(parts)("%s: nothing can be reached before it has an owner, and no version moves by itself", (part) => {
    for (const service of Object.values((load(fileOf(part)) as File).services)) {
      expect(service).not.toHaveProperty("ports");
      expect(service).not.toHaveProperty("networks");
      expect(service.restart).toBe("unless-stopped");
      expect(service.image).not.toMatch(/latest|stable/);
    }
  });

  it("keeps the films out of the nightly copy: with them it soon wouldn't fit any more", () => {
    expect(PARTS.films.volumes).toContain("switchyard-films-media");
    expect(readFileSync("backup/backup.sh", "utf8")).toContain("switchyard-films-media) row outside");
  });

  it("knows its kits and parts, and nothing that every object has", () => {
    expect([isKit("home"), isKit("toString"), isPart("papers"), isPart("constructor"), isPart(3)]).toEqual([true, false, true, false, false]);
    for (const [id, { parts: of }] of Object.entries(KITS)) for (const part of of) expect(PARTS[part].kit).toBe(id);
  });
});
