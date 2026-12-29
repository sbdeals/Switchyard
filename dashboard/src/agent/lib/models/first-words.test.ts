import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("node:os", async (original) => ({ ...(await original<object>()), release: () => "6.12.0" }));
/** The assistant's own computer. `zone` null: it sleeps. */
const box = vi.hoisted(() => ({ zone: null as string | null }));
vi.mock("../containers", async (original) => ({
  ...(await original<object>()),
  runInBox: async () => { if (!box.zone) throw new Error("no such container"); return { code: 0, out: `${box.zone}\n`, err: "" }; },
}));

import { characterOf } from "../assistant/home";
import { closeDb } from "../core/db";
import { changeSettings, getSettings } from "../core/settings";
import { allTools } from "../gateway/registry";
import { firstWords, switchyardTools } from "./first-words";
import { DEFAULT_OPTIONS } from "./options";
import type { ActiveBrain } from "./types";

const brain: ActiveBrain = { id: "local", label: "Small on this computer", local: true, model: "switchyard/small", speaks: "chat", contextLength: 65_536, maxOutput: 4_096, vision: false, options: DEFAULT_OPTIONS };
const NOW = new Date("2026-12-26T23:30:00Z");

beforeEach(() => {
  closeDb();
  box.zone = null;
});

describe("the words at the start of a conversation", () => {
  it.each([
    ["Europe/Berlin", "CET", "Sunday, December 27, 2026 (Europe/Berlin, CET, UTC+01:00)"],
    ["Asia/Kolkata", "IST", "Sunday, December 27, 2026 (Asia/Kolkata, IST, UTC+05:30)"],
    ["UTC", "UTC", "Saturday, December 26, 2026 (UTC, UTC+00:00)"],
    // While its computer sleeps, as good as can be known from here.
    ["Europe/Berlin", null, "Sunday, December 27, 2026 (Europe/Berlin, CET, UTC+01:00)"],
    ["America/New_York", null, "Saturday, December 26, 2026 (America/New_York, EST, UTC-05:00)"],
    ["Asia/Kolkata", null, "Sunday, December 27, 2026 (Asia/Kolkata, +0530, UTC+05:30)"],
  ])("name the owner's day in %s", async (timezone, zone, day) => {
    box.zone = zone;
    changeSettings("assistant", { timezone });
    expect((await firstWords(brain, NOW)).system).toContain(`\n\nConversation started: ${day}\nModel: switchyard/small\nProvider: custom\nPlatform: desktop\n\n# Hermes runtime environment\n\nHost: Linux (6.12.0)\n`);
  });

  it("includes only approved notes in the local warmup while consent is active", async () => {
    box.zone = "UTC";
    changeSettings("memory", { memories: [
      { id: "one", kind: "notes", text: "The shop matters most." },
      { id: "two", kind: "owner", text: "Green tea.", pending: true },
    ] });
    const off = await firstWords(brain, NOW);
    expect(off.system.startsWith(characterOf(getSettings("assistant"), brain).trim())).toBe(true);
    expect(off.system).not.toContain("The shop matters most.");
    expect(off.system).not.toContain("You have persistent memory");
    changeSettings("memory", { enabled: true });
    const { system } = await firstWords(brain, NOW);
    expect(system).toContain("The shop matters most.");
    expect(system).not.toContain("Green tea.");
    changeSettings("memory", { enabled: false });
    expect((await firstWords(brain, NOW)).hash).toBe(off.hash);
  });

  it("are the same as long as nothing changed", async () => {
    box.zone = "UTC";
    const { hash } = await firstWords(brain, NOW);
    expect((await firstWords(brain, new Date(NOW.getTime() + 20 * 60_000))).hash).toBe(hash);
    changeSettings("memory", { enabled: true, memories: [{ id: "one", kind: "notes", text: "The shop matters most." }] });
    expect((await firstWords(brain, NOW)).hash).not.toBe(hash);
  });

  it("come with a few simple tools, written the way the engine writes them", async () => {
    const tools = await switchyardTools(true);
    const names = tools.map(({ function: { name } }) => name);
    expect(names).toEqual([...names].sort());
    expect(names).toContain("mcp__switchyard__list_apps");
    expect(names).not.toContain("mcp__switchyard__run_in_app");
    expect(tools.find(({ function: { name } }) => name.endsWith("__list_apps"))!.function.parameters).toEqual({ type: "object", properties: {}, required: [] });
    const full = (await firstWords(brain, NOW)).tools.map((tool) => tool.function.name);
    expect(full).toContain("mcp__switchyard__run_in_app");
    expect(full).toEqual(expect.arrayContaining(["mcp__switchyard__deploy_folder", "mcp__switchyard__publish_folder", "mcp__switchyard__check_request"]));
    expect(full).not.toContain("memory");
    expect(JSON.stringify(tools).length).toBeLessThan(13_000);
  });

  it("the basic set omits advanced tools only by explicit choice", async () => {
    // The sentence is under "What it can do", in plain words. If this list changes, correct it. The tools of the kits are in lib/kits/tools.test.ts.
    expect((await allTools()).filter(({ advanced }) => advanced).map(({ name }) => name).sort()).toEqual([
      "add_stack", "add_storage", "check_request", "copy_owner_file", "delete_project", "deploy_folder", "make_project", "make_public", "planned_tasks",
      "publish_folder", "run_in_app", "save_owner_file", "tidy_owner_files", "wall_project",
    ]);
  });
});
