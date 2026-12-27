import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ActionReceipt } from "./receipts";
import { AgentSessionStore } from "./store";
import { RECEIPT_LIMIT } from "./types";

vi.mock("server-only", () => ({}));

it("bounds the encrypted history across projects and replaces a claim without duplicating it", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-receipts-"));
  try {
    const open = () => new AgentSessionStore("user:alice", root, "test-secret");
    const entries = Array.from({ length: RECEIPT_LIMIT + 1 }, (_, index): ActionReceipt => ({
      approvalId: randomUUID(), actorId: "alice", role: "admin", projectId: index % 2 ? "a" : "b",
      environmentId: "env", targetType: "application", targetId: "orders",
      operation: "service.restart", decision: "direct", decidedAt: new Date().toISOString(), outcome: "unconfirmed",
    }));
    for (const entry of entries) await open().saveReceipt(entry);
    const newest = entries.at(-1)!;
    newest.outcome = "failed";
    newest.completedAt = new Date().toISOString();
    await open().saveReceipt(newest);
    expect(await open().readReceipts()).toEqual(entries.slice(1).reverse());
    expect(await open().list({ projectId: "a" })).toEqual([]);
    await expect(open().delete("receipts", () => {})).rejects.toMatchObject({ status: 400 });
    const untrusted = { ...newest, prompt: "private" };
    await expect(open().saveReceipt(untrusted)).rejects.toThrow("Invalid session record");
    expect(await open().readReceipts()).toHaveLength(RECEIPT_LIMIT);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
