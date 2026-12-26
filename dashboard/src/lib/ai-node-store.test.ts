import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aiKey, editAiNode, readAiNodes, updateAiNodes } from "./ai-node-store";
import { DEFAULT_AI_PLAN } from "./ai-nodes/catalog";

vi.mock("server-only", () => ({}));
const scope = { projectId: "project", environmentId: "staging" };
const draft = {
  name: "Test", providerType: "vllm", endpointUrl: "http://host.docker.internal:8000/v1/",
  defaultModel: "org/model:1", apiKey: "test-private-credential",
};
let root: string;
let directory: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ai-storage-"));
  directory = join(root, "ai-nodes");
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test dashboard secret");
  vi.stubEnv("SWITCHYARD_AI_NODES_DIR", undefined);
  vi.stubEnv("SWITCHYARD_AGENT_KEY_FILE", join(root, "agent-key.json"));
  vi.stubEnv("DOKPLOY_URL", "https://control.test");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe("AI node metadata", () => {
  it("round trips validated planning metadata without changing credentials or legacy records", async () => {
    const legacy = editAiNode(scope, draft);
    expect(legacy.node).not.toHaveProperty("plan");
    const plan = { ...DEFAULT_AI_PLAN, turboQuant: true };
    const record = editAiNode(scope, { plan }, legacy);
    expect(record.sealedKey).toBe(legacy.sealedKey);
    await updateAiNodes(scope, records => records.push(record));
    const [saved] = await readAiNodes(scope);
    expect(saved.node.plan).toEqual(plan);
    expect(aiKey(saved)).toBe(draft.apiKey);
    expect(editAiNode(scope, { plan: null }, saved).node).toEqual(legacy.node);
  });

  it("never accepts extra plan fields, companion endpoints or insecure cloud plan URLs", () => {
    for (const plan of [
      { ...DEFAULT_AI_PLAN, apiKey: "hidden" }, { ...DEFAULT_AI_PLAN, tier: "unknown" },
      { ...DEFAULT_AI_PLAN, presetId: "deskdive" }, { ...DEFAULT_AI_PLAN, turboQuant: 1 },
    ]) expect(() => editAiNode(scope, { ...draft, plan })).toThrow(/chat model/);
    for (const tier of ["tee", "policy"]) {
      const plan = { ...DEFAULT_AI_PLAN, tier };
      expect(() => editAiNode(scope, { ...draft, plan })).toThrow(/HTTPS/);
      expect(editAiNode(scope, { ...draft, plan, endpointUrl: "https://model.test" }).node.plan).toEqual(plan);
    }
  });

  it("keeps server-only envelopes durable, private and scoped across hosts and environments", async () => {
    const record = editAiNode(scope, draft);
    expect(record.node.endpointUrl).toBe("http://host.docker.internal:8000/v1");
    await updateAiNodes(scope, (records) => records.push(record));
    const files = await readdir(directory);
    expect(files).toEqual([expect.stringMatching(/^[a-f0-9]{64}\.json$/)]);
    const file = join(directory, files[0]);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readFile(file, "utf8")).not.toContain(draft.apiKey);
    const [saved] = await readAiNodes(scope);
    expect(aiKey(saved)).toBe(draft.apiKey);
    expect(await readAiNodes({ ...scope, projectId: "other" })).toEqual([]);
    expect(await readAiNodes({ ...scope, environmentId: "other" })).toEqual([]);
    vi.stubEnv("DOKPLOY_URL", "https://other.test");
    expect(await readAiNodes(scope)).toEqual([]);
    expect(() => aiKey(saved)).toThrow(/saved key/);
  });

  it("authenticates ciphertext against the node and endpoint and supports recovery after secret rotation", () => {
    const first = editAiNode(scope, draft);
    const second = editAiNode(scope, draft);
    expect(first.sealedKey).not.toBe(second.sealedKey);
    expect(() => aiKey({ ...second, sealedKey: first.sealedKey })).toThrow(/saved key/);
    expect(() => aiKey({ ...first, node: { ...first.node, endpointUrl: "http://other" } })).toThrow(/saved key/);
    expect(() => aiKey({ ...first, sealedKey: first.sealedKey!.slice(2) })).toThrow(/saved key/);
    vi.stubEnv("SWITCHYARD_SESSION_SECRET", "next secret");
    expect(() => aiKey(first)).toThrow(/saved key/);
    expect(aiKey(editAiNode(scope, { apiKey: "rotated" }, first))).toBe("rotated");
    expect(aiKey(editAiNode(scope, { apiKey: null }, first))).toBeUndefined();
  });

  it("serializes concurrent edits and retains the last good state if an edit fails", async () => {
    const record = editAiNode(scope, draft);
    await updateAiNodes(scope, (records) => records.push(record));
    const edits = [{ fallbackModel: "smaller" }, { name: "Renamed" }, { position: { x: 3, y: 7 } }];
    await Promise.all(edits.map((input) => updateAiNodes(scope, (records) => {
      records[0] = editAiNode(scope, input, records[0]);
    })));
    await expect(updateAiNodes(scope, (records) => {
      records.pop();
      throw new Error("abort");
    })).rejects.toThrow("abort");
    const [updated] = await readAiNodes(scope);
    expect(updated.node).toEqual(Object.assign({}, record.node, ...edits));
    expect(updated.sealedKey).toBe(record.sealedKey);
    const cleared = editAiNode(scope, { fallbackModel: null, position: null }, updated);
    expect(cleared.node.fallbackModel).toBeUndefined();
    expect(cleared.node.position).toBeUndefined();
  });

  it("refuses a cross-scope edit and fails closed on duplicate stored IDs", async () => {
    const record = editAiNode(scope, draft);
    expect(() => editAiNode({ ...scope, projectId: "other" }, { name: "Moved" }, record)).toThrow(/not found/);
    await updateAiNodes(scope, (records) => records.push(record, record));
    await expect(readAiNodes(scope)).rejects.toMatchObject({ status: 503 });
  });

  it("does not overwrite a damaged record or include its contents in diagnostics", async () => {
    await updateAiNodes(scope, (records) => records.push(editAiNode(scope, draft)));
    const file = join(directory, (await readdir(directory))[0]);
    await writeFile(file, draft.apiKey);
    const edit = vi.fn();
    await expect(updateAiNodes(scope, edit)).rejects.toMatchObject({
      status: 503, message: expect.not.stringContaining(draft.apiKey),
    });
    expect(edit).not.toHaveBeenCalled();
    expect(await readFile(file, "utf8")).toBe(draft.apiKey);
  });

  it.each([
    { name: " " }, { name: "a\nb" }, { providerType: "__proto__" }, { providerType: null },
    { defaultModel: "" }, { defaultModel: "name # dotenv" }, { fallbackModel: 2 }, { fallbackModel: "$VAR" },
    { apiKey: "invalid\r\nHeader:value" }, { apiKey: 1 }, { apiKey: "x".repeat(4097) },
    { position: { x: 1, y: 1, extra: "ignored" } }, { position: { x: Infinity, y: 1 } }, { position: { y: "0", x: 1 } }, { sealedKey: "fake" },
  ])("rejects invalid or read-only data #%#", (input) => {
    expect(() => editAiNode(scope, { ...draft, ...input })).toThrow();
  });
});
