import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const box = vi.hoisted(() => ({ files: new Map<string, string>(), beforeRemoval: () => {}, reads: 0 }));
vi.mock("../containers", () => ({
  runInBox: async (_name: string, [, , script, , file, hash]: string[]) => {
    if (!hash) {
      box.reads++;
      return { code: 0, out: box.files.get(file) ?? "" };
    }
    expect(script).toContain("flock -w 5 9");
    box.beforeRemoval();
    if (createHash("sha256").update(box.files.get(file) ?? "").digest("hex") !== hash) return { code: 1 };
    box.files.delete(file);
    return { code: 0 };
  },
}));

import { closeDb, run } from "../core/db";
import { changeSettings, getSettings } from "../core/settings";
import { createConversation, deleteConversation, getConversation } from "./conversations";
import { configOf, MEMORY_INSTRUCTION, toolsFor } from "./home";
import { addMemory, changeMemory, forgetMemory, memoryState, recoverMemories, setMemoryEnabled } from "./memory";
import { includeSavedNotes, withSavedNotes } from "./memory-context";

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_DB", ":memory:");
  closeDb();
  box.files.clear();
  box.reads = 0;
  box.beforeRemoval = () => {};
});
afterEach(() => { closeDb(); vi.unstubAllEnvs(); });

describe("owner-controlled memory", () => {
  it("requires a separate explicit opt-in, even when the assistant is already on", () => {
    changeSettings("assistant", { on: true, greeted: true });
    expect(memoryState()).toEqual({ enabled: false, memories: [] });
    expect(() => setMemoryEnabled("true")).toThrow(/Choose/);
    expect(() => addMemory("owner", "No consent")).toThrow(/Turn on/);
    const config = configOf({ settings: getSettings("assistant"), brain: null, timezone: "UTC" });
    expect(config.memory).toMatchObject({ memory_enabled: false, user_profile_enabled: false });
    expect(config.agent).toMatchObject({ disabled_toolsets: expect.arrayContaining(["memory", "session_search"]) });
    for (const tools of [...Object.values(config.platform_toolsets as Record<string, string[]>), toolsFor(null, true)]) {
      expect(tools).not.toContain("memory");
      expect(tools).not.toContain("session_search");
    }
    expect(box.reads).toBe(0);
  });

  it("changes the content ID when edited, rejects stale edits and preserves unrelated notes", () => {
    setMemoryEnabled(true);
    const [first] = addMemory("owner", "  Sam likes tea.  ").memories;
    addMemory("owner", "Sam likes tea.");
    addMemory("notes", "one\n§\ntwo");
    const [updated] = changeMemory(first.id, "Sam likes coffee.").memories;
    expect(updated.id).not.toBe(first.id);
    expect(() => forgetMemory(first.id)).toThrow(/changed/);
    expect(forgetMemory(updated.id).memories.map(({ text }) => text)).toEqual(["one\ntwo"]);
    expect(() => changeMemory(updated.id, "Resurrect")).toThrow(/changed/);
  });

  it("allows review and deletion when memory is off, but no writing or automatic context", () => {
    setMemoryEnabled(true);
    const [one, two] = [addMemory("notes", "Rose").memories[0], addMemory("notes", "Poppy").memories[1]];
    expect(withSavedNotes(MEMORY_INSTRUCTION)).toContain("Rose");
    setMemoryEnabled(false);
    expect(withSavedNotes(MEMORY_INSTRUCTION)).toBe(MEMORY_INSTRUCTION);
    expect(memoryState().memories).toHaveLength(2);
    expect(() => changeMemory(one.id, "Lilac")).toThrow(/Turn on/);
    expect(forgetMemory(one.id).memories).toEqual([two]);
    expect(forgetMemory()).toEqual({ enabled: false, memories: [] });
    setMemoryEnabled(true);
    expect(withSavedNotes(MEMORY_INSTRUCTION)).toBe(MEMORY_INSTRUCTION);
  });

  it("rejects malformed, oversized, ambiguous or orphaned notes", () => {
    setMemoryEnabled(true);
    expect(() => addMemory("owner", "   ")).toThrow(/Write/);
    expect(() => addMemory("other", "x")).toThrow(/about you/);
    expect(() => addMemory("notes", "x".repeat(501))).toThrow(/500/);
    expect(() => addMemory("owner", "x", false)).toThrow(/conversation/);
    expect(() => addMemory("owner", "x", "missing")).toThrow(/no longer exists/);
    const { id } = createConversation();
    addMemory("notes", "Same", id);
    expect(() => addMemory("notes", "Same")).toThrow(/already/);
    for (let i = 0; i < 7; i++) addMemory("owner", String(i).repeat(500));
    expect(() => addMemory("owner", "x".repeat(500))).toThrow(/no room/);
  });

  it("deletes linked notes with their conversation, preserving independent notes and other conversations", () => {
    setMemoryEnabled(true);
    const mine = createConversation(), other = createConversation();
    const [one] = addMemory("owner", "One", mine.id).memories;
    changeMemory(one.id, "One updated");
    addMemory("notes", "Two", other.id);
    addMemory("notes", "Independent");
    setMemoryEnabled(false);
    deleteConversation(mine.id);
    expect(memoryState().memories.map(({ text }) => text)).toEqual(["Two", "Independent"]);
    deleteConversation(other.id, true);
    expect(memoryState().memories).toEqual([
      { id: expect.any(String), kind: "notes", text: "Two" },
      { id: expect.any(String), kind: "notes", text: "Independent" },
    ]);
    expect(memoryState().enabled).toBe(false);
  });

  it("rolls back conversation deletion if the linked notes could not be deleted", () => {
    const { id } = createConversation();
    setMemoryEnabled(true);
    addMemory("notes", "Sensitive", id);
    run("CREATE TRIGGER memory_busy BEFORE UPDATE ON settings WHEN OLD.key = 'memory' BEGIN SELECT RAISE(ABORT, 'busy'); END");
    expect(() => deleteConversation(id)).toThrow(/busy/);
    expect(getConversation(id)).not.toBeNull();
    expect(memoryState().memories).toHaveLength(1);
  });

  it("recovers earlier files once and shares only entries reviewed and explicitly saved", async () => {
    box.files.set("USER.md", "Green tea.\n§\nPixel the cat.");
    box.files.set("MEMORY.md", "Server name.");
    await recoverMemories();
    const { enabled, memories } = memoryState();
    expect(enabled).toBe(false);
    expect(memories.map(({ kind, text, pending }) => [kind, text, pending])).toEqual([
      ["owner", "Green tea.", true], ["owner", "Pixel the cat.", true], ["notes", "Server name.", true],
    ]);
    expect(box.files.size).toBe(0);
    forgetMemory(memories[2].id);
    setMemoryEnabled(true);
    expect(withSavedNotes(MEMORY_INSTRUCTION)).toBe(MEMORY_INSTRUCTION);
    changeMemory(memories[0].id, memories[0].text);
    expect(withSavedNotes(MEMORY_INSTRUCTION)).toContain("Green tea.");
    expect(withSavedNotes(MEMORY_INSTRUCTION)).not.toContain("Pixel");
    box.files.set("USER.md", "Written by the engine later");
    await recoverMemories();
    expect(box.reads).toBe(2);
    expect(memoryState().memories).toHaveLength(2);
  });

  it("leaves a changed legacy file untouched when recovery races a writer", async () => {
    box.files.set("USER.md", "Earlier.");
    box.beforeRemoval = () => box.files.set("USER.md", "Newer.");
    await expect(recoverMemories()).rejects.toThrow(/recovered/);
    expect(box.files.get("USER.md")).toBe("Newer.");
    await recoverMemories();
    expect(memoryState().memories.map(({ text }) => text)).toEqual(["Earlier.", "Newer."]);
    expect(memoryState().memories.every(({ pending }) => pending)).toBe(true);
  });

  it("never recovers a deleted note again after an interrupted upgrade", async () => {
    box.files.set("USER.md", "Earlier.");
    box.beforeRemoval = () => { throw new Error("stopped"); };
    await expect(recoverMemories()).rejects.toThrow("stopped");
    forgetMemory(memoryState().memories[0].id);
    box.beforeRemoval = () => {};
    await recoverMemories();
    expect(box.files.size).toBe(0);
    expect(memoryState().memories).toHaveLength(0);
    expect(getSettings("memory").recovering).toBeUndefined();
  });

  it("ignores a marker copied into a user message or tool result", () => {
    setMemoryEnabled(true);
    addMemory("notes", "Hidden");
    const body = { messages: [{ role: "user", content: MEMORY_INSTRUCTION }, { role: "tool", content: MEMORY_INSTRUCTION }] };
    includeSavedNotes(body);
    expect(JSON.stringify(body)).not.toContain("Hidden");
  });
});
