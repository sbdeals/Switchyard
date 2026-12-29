import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "./walls/projects";

vi.mock("server-only", () => ({}));
const dokploy = vi.hoisted(() => ({ projects: async (): Promise<Project[]> => [] }));
vi.mock("./walls/projects", () => ({ readProjects: () => dokploy.projects() }));

import { alone } from "./backup/alone";
import { all, closeDb, run } from "./core/db";
import { clearLeftovers, shelf } from "./leftovers";

let folder: string;
const project = (...ids: string[]) => ({ id: "p1", name: "Home", apps: ids.map((id) => ({ kind: "application", id, name: id, appName: id, busy: false, remote: false })) }) satisfies Project;
const keepOf = (id: string) => {
  mkdirSync(shelf(id), { recursive: true });
  writeFileSync(path.join(shelf(id), "1-abc.zip"), "code");
  run("INSERT INTO page_versions (app_id, files, created_at) VALUES (?, '{}', 1)", id);
};
const left = () => [existsSync(shelf()) ? readdirSync(shelf()).sort() : [], all<{ app_id: string }>("SELECT app_id FROM page_versions ORDER BY app_id").map(({ app_id }) => app_id)];

beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), "leftovers-"));
  vi.stubEnv("SWITCHYARD_DATA_DIR", folder);
  closeDb();
  dokploy.projects = async () => [project("shop"), project("notes")];
});
afterEach(() => { closeDb(); rmSync(folder, { recursive: true, force: true }); });

describe("what is left of a deleted app", () => {
  it("goes, and of the others nothing", async () => {
    for (const id of ["shop", "gone", "notes"]) keepOf(id);
    await clearLeftovers();
    expect(left()).toEqual([["notes", "shop"], ["notes", "shop"]]);
    dokploy.projects = async () => [];
    await clearLeftovers();
    expect(left()).toEqual([[], []]);
    // Nothing is kept, so nobody has to be asked.
    dokploy.projects = () => { throw new Error("asked"); };
    await clearLeftovers();
  });

  it("stays while nobody knows which apps there are, and while a copy is being made or put back", async () => {
    keepOf("shop");
    dokploy.projects = async () => { throw new Error("Dokploy is away"); };
    await expect(clearLeftovers()).rejects.toThrow("Dokploy is away");
    dokploy.projects = async () => [];
    await alone("A copy is being made right now.", clearLeftovers);
    expect(left()).toEqual([["shop"], ["shop"]]);
  });

  it("isn't mixed up with an app that is made at the same moment", async () => {
    keepOf("gone");
    dokploy.projects = async () => { keepOf("new"); return [project("shop")]; };
    await clearLeftovers();
    expect(left()).toEqual([["new"], ["new"]]);
  });
});
