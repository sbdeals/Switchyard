import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const fake = vi.hoisted(() => ({ runs: [] as { code: number; lines: string[] }[], started: [] as { command?: string[]; env?: Record<string, string>; image: string; folders?: { from: string }[] }[], kept: "unfinished", service: "dokploy/dokploy:v1" as string | null, images: [] as { Created: number; RepoTags?: string[] }[] }));
vi.mock("dockerode", () => ({ default: class {
  getService = () => ({ inspect: async () => { if (!fake.service) throw Object.assign(new Error("no such service"), { statusCode: 404 }); return { Spec: { TaskTemplate: { ContainerSpec: { Image: fake.service } } } }; } });
  listImages = async () => fake.images;
} }));
vi.mock("../containers", () => ({
  startOnce: async (box: (typeof fake.started)[number]) => { fake.started.push(box); }, boxState: async () => null,
  followBox: async (_: string, onLine: (line: string, complaint: boolean) => void) => { const { code, lines } = fake.runs.shift()!; for (const line of lines) onLine(line.replaceAll(" | ", "\t"), false); return { code }; },
}));
vi.mock("./wake", () => ({ wakeFrozen: async () => fake.kept }));
vi.mock("./place", () => ({ placeOf: async (folder: string) => ({ source: folder || "/usual", shown: folder, chosen: folder !== "", hidden: false }) }));
import { closeDb } from "../core/db";
import { changeSettings } from "../core/settings";
import { runHelper } from "./helper";

const LIST = ["changed", "copy | 2026-12-26T03-00-00Z | night | 1 | 2 | 5 | ", "folder | 1 | 2 | same"];
beforeEach(() => { Object.assign(fake, { runs: [], started: [], kept: "unfinished", service: "dokploy/dokploy:v1", images: [] }); });

it("works without Dokploy, as long as its image is here: a copy brings it back", async () => {
  Object.assign(fake, { service: null, images: [{ Created: 1, RepoTags: ["dokploy/dokploy:v1"] }, { Created: 2, RepoTags: ["dokploy/dokploy:v2"] }], runs: [{ code: 0, lines: LIST }, { code: 0, lines: LIST }] });
  await runHelper(["list"]);
  expect(fake.started[0].image).toBe("dokploy/dokploy:v2");
  fake.images = [];
  await expect(runHelper(["list"])).rejects.toThrow("Dokploy doesn't run on this computer");
});

describe("a program that ended in the middle", () => {
  it("one app is back once the next one has finished it", async () => {
    fake.runs = [{ code: 137, lines: ["from | 2026-12-26T03-00-00Z | shop", "doing | on | shop | "] }, { code: 0, lines: LIST }];
    expect(await runHelper(["one", "2026-12-26T03-00-00Z", "shop"])).toMatchObject({ code: 137, heard: { back: ["shop"], changed: true, copies: [{ id: "2026-12-26T03-00-00Z" }] } });
    expect(fake.started.map(({ command }) => command?.[0])).toEqual(["one", "list"]);
  });

  it("everything isn't back because its files are", async () => {
    const unfinished = "unfinished | 2026-12-26T03-00-00Z |  | 1798254000 | files";
    fake.runs = [{ code: 137, lines: ["from | 2026-12-26T03-00-00Z", "changed"] }, { code: 0, lines: [...LIST, unfinished] }];
    expect(await runHelper(["all", "2026-12-26T03-00-00Z"])).toMatchObject({ heard: { back: null, changed: true, unfinished: { done: ["files"] } } });
  });
});

it("finds the copies also when Switchyard's own notes are damaged: a copy brings them back", async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "switchyard-helper-"));
  vi.stubEnv("SWITCHYARD_DATA_DIR", folder);
  vi.stubEnv("SWITCHYARD_DB", path.join(folder, "switchyard.db"));
  vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    fake.runs = Array.from({ length: 4 }, () => ({ code: 0, lines: LIST }));
    changeSettings("backup", { folder: "/mnt/disk" });
    await runHelper(["list"]);
    closeDb();
    writeFileSync(path.join(folder, "switchyard.db"), "not a database".repeat(400));
    await runHelper(["list"]);
    expect(fake.started.map(({ folders }) => folders?.[0]?.from)).toEqual(["/mnt/disk", "/mnt/disk"]);
    // Back in the usual place, the other one is forgotten.
    closeDb();
    for (const name of ["switchyard.db", "switchyard.db.used"]) rmSync(path.join(folder, name));
    await runHelper(["list"]);
    closeDb();
    writeFileSync(path.join(folder, "switchyard.db"), "not a database".repeat(400));
    await runHelper(["list"]);
    expect(fake.started.slice(2).map(({ folders }) => folders)).toEqual([[], []]);
  } finally {
    closeDb();
    vi.unstubAllEnvs();
    rmSync(folder, { recursive: true, force: true });
  }
});
