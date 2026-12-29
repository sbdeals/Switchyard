import { load } from "js-yaml";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("../core/owner", () => ({}));

import { fileOf } from "./catalogue";
import { filmsFile } from "./films-file";

type File = { services: { jellyfin: { volumes: unknown[]; ports?: string[]; environment: Record<string, string>; mem_limit: string } } };
const app = (text: string) => (load(text) as File).services.jellyfin;

describe("the file of the films app", () => {
  const text = fileOf("films");

  it("opens the door for televisions and closes it again", () => {
    const open = filmsFile(text, { folders: [], door: true });
    expect(app(open).ports).toEqual(["8096:8096"]);
    expect(filmsFile(open, { folders: [], door: true })).toBe(open);
    expect(load(filmsFile(open, { folders: [], door: false }))).toEqual(load(text));
    expect(open.startsWith("# Films with Jellyfin.")).toBe(true);
  });

  it("shows folders only for reading, whatever is in their names", () => {
    const one = filmsFile(text, { folders: [{ name: "Old $films", path: "/home/me/Old $films: 1990" }], door: false });
    expect(app(one).volumes).toEqual([
      "config:/config", "cache:/cache", "films:/media/Films",
      { type: "bind", source: "/home/me/Old $$films: 1990", target: "/media/Films/Old $$films", read_only: true, bind: { create_host_path: false } },
    ]);
    expect(app(filmsFile(one, { folders: [], door: false })).volumes).toHaveLength(3);
  });

  it("leaves what the owner changed", () => {
    const changed = text.replace("mem_limit: 2g", "mem_limit: 6g\n    ports:\n      - \"9000:9000\"");
    const next = app(filmsFile(changed, { folders: [{ name: "Films", path: "/srv/films" }], door: true }));
    expect([next.mem_limit, next.ports]).toEqual(["6g", ["9000:9000", "8096:8096"]]);
    expect(next.environment.JELLYFIN_PublishedServerUrl).toBe("${HOME_ADDRESS}");
    expect(() => filmsFile("services:\n  other: {}\n", { folders: [], door: true })).toThrow(/doesn't find its way/);
  });
});
