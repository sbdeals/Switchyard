import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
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
