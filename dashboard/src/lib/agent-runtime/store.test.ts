import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readdir, readFile, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { digest, handoffSessionDriver } from "./handoff";
import { AgentSessionStore } from "./store";
import type { AgentSession } from "./types";

vi.mock("server-only", () => ({}));

let root: string;
const scope = { projectId: "project", environmentId: "env" };
const cursor = { graphRevision: "rev", policyRevision: "1", sequence: 1, viewId: "view", snapshotId: "snapshot" };
const session = (): AgentSession => ({
  id: randomUUID(), ...scope, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  activeDriver: "codex-cli", cursor: { ...cursor }, snapshots: [cursor], turns: [], resources: [],
  handoffs: [], approvals: [],
});
const open = (owner = "owner") => new AgentSessionStore(owner, root, "test-key");
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "agent-store-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("agent journal", () => {
  it("survives reopening, isolates principal and exact scope, encrypts prose and rejects altered records", async () => {
    const initial = session();
    initial.turns.push({
      id: randomUUID(), driverId: "codex-cli", createdAt: initial.createdAt, cursor, kind: "ask", source: "builtin",
      prompt: "unmarked-password-canary", response: "provider-canary", approvalIds: [],
      artifact: { id: "a", kind: "context.read", summary: "one service", graphRevision: "rev", serviceIds: [] },
    });
    await open().create(initial);
    expect(await open().get(initial.id)).toEqual(initial);
    expect(await open().list(scope)).toEqual([initial]);
    expect(await open().list({ projectId: "project" })).toEqual([]);
    expect(await open().list({ ...scope, environmentId: "private" })).toEqual([]);
    expect(await open("another").list(scope)).toEqual([]);
    expect(await new AgentSessionStore("owner", root, "rotated-key").list(scope)).toEqual([]);
    await expect(open("another").get(initial.id)).rejects.toMatchObject({ status: 404 });
    await expect(open().get("../config")).rejects.toMatchObject({ status: 400 });
    await expect(open().create(initial)).rejects.toMatchObject({ status: 409 });

    const dir = join(root, (await readdir(root))[0]);
    const file = join(dir, initial.id + ".json");
    expect(await readdir(dir)).toEqual([initial.id + ".json"]);
    expect((await stat(root)).mode & 0o777).toBe(0o700);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const text = await readFile(file, "utf8");
    expect(text).not.toMatch(/canary|test-key|owner/);
    await writeFile(file, JSON.stringify({ ...JSON.parse(text), projectId: "other" }));
    await expect(open().get(initial.id)).rejects.toThrow();
  });

  it("serializes parallel writers across store instances, releases on failure and commits only complete snapshots", async () => {
    const initial = session();
    await open().create(initial);
    await Promise.all(Array.from({ length: 12 }, () => open().update(initial.id, async (current) => {
      current.cursor.sequence++;
      await Promise.resolve();
    })));
    expect((await open().get(initial.id)).cursor.sequence).toBe(13);
    await expect(open().update(initial.id, async (current, save) => {
      current.cursor.sequence = 14;
      await save();
      current.cursor.sequence++;
      throw new Error("interrupted dispatch");
    })).rejects.toThrow("interrupted");
    expect((await open().get(initial.id)).cursor.sequence).toBe(14);
    await open().delete(initial.id, () => undefined);
    expect(await open().list(scope)).toEqual([]);
  });

  it("does not replace the journal for a replay or a cancellation before commit", async () => {
    const initial = session();
    await open().create(initial);
    const dir = join(root, (await readdir(root))[0]);
    const file = join(dir, initial.id + ".json");
    const original = await readFile(file, "utf8");
    const abort = vi.fn(() => { throw new Error("canceled"); });
    const replay = await open().update(initial.id, async (session, _checkpoint, unchanged) => {
      unchanged();
      return session;
    }, abort);
    expect(replay).toEqual(initial);
    expect(abort).not.toHaveBeenCalled();
    await expect(open().update(initial.id, async session => {
      session.cursor.sequence++;
    }, abort)).rejects.toThrow("canceled");
    expect(abort).toHaveBeenCalledOnce();
    expect(await open().get(initial.id)).toEqual(initial);
    expect(await readFile(file, "utf8")).toBe(original);
    expect(await readdir(dir)).toEqual([initial.id + ".json"]);
  });

  it("repairs permissions on reopen and isolates bad files without overwriting them", async () => {
    const good = session();
    await open().create(good);
    const dir = join(root, (await readdir(root))[0]);
    const file = join(dir, good.id + ".json");
    await chmod(root, 0o755);
    await chmod(dir, 0o755);
    await chmod(file, 0o644);
    const bad = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await writeFile(join(dir, bad[0] + ".json"), "{canary");
    await symlink(file, join(dir, bad[1] + ".json"));
    await writeFile(join(dir, bad[2] + ".json"), await readFile(file));
    await writeFile(join(dir, bad[3] + ".json"), "");
    await truncate(join(dir, bad[3] + ".json"), 13 * 1024 * 1024);
    expect(await open().list(scope)).toEqual([good]);
    for (const id of bad) {
      await expect(open().get(id)).rejects.toThrow("Invalid session record.");
      const mutate = vi.fn();
      await expect(open().update(id, mutate)).rejects.toThrow("Invalid session record.");
      expect(mutate).not.toHaveBeenCalled();
    }
    expect(await readFile(join(dir, bad[0] + ".json"), "utf8")).toBe("{canary");
    for (const path of [root, dir]) expect((await stat(path)).mode & 0o777).toBe(0o700);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("refuses to follow a session directory symlink on read, list, update or delete", async () => {
    const initial = session();
    await open().create(initial);
    const alias = join(root, "alias");
    await symlink(root, alias, "dir");
    const linked = new AgentSessionStore("owner", alias, "test-key");
    const effect = vi.fn();
    await expect(linked.get(initial.id)).rejects.toThrow("Invalid session directory.");
    await expect(linked.list(scope)).rejects.toThrow("Invalid session directory.");
    await expect(linked.update(initial.id, effect)).rejects.toThrow("Invalid session directory.");
    await expect(linked.delete(initial.id, effect)).rejects.toThrow("Invalid session directory.");
    expect(effect).not.toHaveBeenCalled();
    expect(await open().get(initial.id)).toEqual(initial);
  });

  it("does not steal another worker's claim or write through a mutated record ID", async () => {
    const initial = session();
    await open().create(initial);
    const dir = join(root, (await readdir(root))[0]);
    const lock = join(dir, initial.id + ".json.lock");
    await writeFile(lock, "in progress");
    const effect = vi.fn();
    await expect(open().update(initial.id, effect)).rejects.toMatchObject({ status: 409 });
    await expect(open().delete(initial.id, effect)).rejects.toMatchObject({ status: 409 });
    expect(effect).not.toHaveBeenCalled();
    expect(await readFile(lock, "utf8")).toBe("in progress");
    await rm(lock);
    await expect(open().update(initial.id, async (record) => { record.id = randomUUID(); })).rejects.toThrow();
    expect(await readdir(dir)).toEqual([initial.id + ".json"]);
    expect(await open().get(initial.id)).toEqual(initial);
  });

  it("freezes a deep, canonical handoff checkpoint and never copies a transcript", () => {
    const source = session();
    source.turns.push({
      id: "t", driverId: "codex-cli", createdAt: source.createdAt, cursor, kind: "diagnose", source: "builtin",
      prompt: "transcript-canary", response: "response-canary", approvalIds: [],
      artifact: { id: "a", kind: "diagnosis.run", summary: "one failed service", graphRevision: "rev", serviceIds: ["s"] },
    });
    const first = handoffSessionDriver(source, "claude-code");
    const second = handoffSessionDriver(source, "local-ollama");
    expect(source.activeDriver).toBe("local-ollama");
    expect(second.fromDriver).toBe("claude-code");
    expect(second.cursor).toEqual(first.cursor);
    expect(second.summary).toEqual(["diagnosis.run — one failed service"]);
    expect(second.openArtifacts).toEqual([source.turns[0].artifact]);
    expect(JSON.stringify(second)).not.toContain("canary");
    const { digest: fingerprint, ...packet } = second;
    expect(fingerprint).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(digest(Object.fromEntries(Object.entries(packet).reverse()))).toBe(fingerprint);
    expect(digest({ ...packet, toDriver: "codex-cli" })).not.toBe(fingerprint);
    source.cursor.sequence++;
    expect(first.cursor.sequence).toBe(1);
    expect(Object.isFrozen(first.openArtifacts[0].serviceIds)).toBe(true);
    expect(() => handoffSessionDriver(source, "local-ollama")).toThrow();
  });
});
