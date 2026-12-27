import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { actionReceipt, type ActionReceipt } from "./receipts";
import { AgentSessionStore } from "./store";
import { toolCatalog } from "./tools/catalog";
import { RECEIPT_LIMIT } from "./types";

vi.mock("server-only", () => ({}));

const tool = {
  approvalId: randomUUID(), actorId: "alice-id", role: "editor", organizationId: "org-id",
  projectId: "project-id", targetType: "project", targetId: "project-id",
  operation: "ask_for_secret", decision: "approved", decidedAt: new Date().toISOString(), outcome: "unconfirmed",
} satisfies ActionReceipt;

it("accepts each catalog operation in a project or an individual environment", () => {
  for (const { name } of toolCatalog) {
    for (const environmentId of [undefined, "prod"]) {
      const entry = { ...tool, operation: name, environmentId };
      expect(actionReceipt.parse(entry)).toEqual(entry);
    }
  }
});

it("keeps project tools separate from legacy actions and rejects private payloads", () => {
  const legacy = { ...tool, targetType: "template", targetId: "redis", operation: "blueprint.apply", templateVersion: "v1" };
  expect(actionReceipt.safeParse({ ...legacy, environmentId: "prod" }).success).toBe(true);
  expect(actionReceipt.safeParse(legacy).success).toBe(false);
  for (const overrides of [
    { targetId: "other" }, { targetType: "application", environmentId: "prod" },
    { operation: "service.deploy", environmentId: "prod" }, { operation: "unknown" },
    { environmentId: "" }, { environmentId: null }, { templateVersion: "v1" },
    { input: {} }, { fields: { key: "secret" } }, { preview: "private" }, { output: "private" }, { reason: "private" },
  ]) {
    expect(actionReceipt.safeParse({ ...tool, ...overrides }).success).toBe(false);
  }
});

it("encrypts tool decisions alongside legacy receipts and isolates them by principal", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-tool-receipts-"));
  try {
    const open = (actor = "alice-id") => new AgentSessionStore(`user:${actor}`, root, "test-secret");
    const legacy: ActionReceipt = {
      ...tool, approvalId: randomUUID(), targetType: "compose", targetId: "orders",
      operation: "service.deploy", environmentId: "prod",
    };
    await open().saveReceipt(legacy);
    await open().saveReceipt(tool);
    const completed = { ...tool, outcome: "acknowledged", completedAt: new Date().toISOString() } satisfies ActionReceipt;
    await open().saveReceipt(completed);
    const untrusted = { ...completed, output: "private result" };
    await expect(open().saveReceipt(untrusted)).rejects.toThrow("Invalid session record");
    expect(await open().readReceipts()).toEqual([completed, legacy]);
    expect(await open("peer-id").readReceipts()).toEqual([]);
    const file = await readFile(join(root, (await readdir(root))[0], "receipts.json"), "utf8");
    expect(file).not.toMatch(/alice-id|project-id|ask_for_secret|private result|service\.deploy/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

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
