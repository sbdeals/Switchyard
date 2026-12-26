import { createHmac, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publicRequest } from "@/lib/platform/network";
import * as state from "@/lib/platform/state";
import {
  dryRun, generateWebhookSecret, getWorkflow, listWorkflows, receiveWebhook, rotateWebhook, runHistory,
  runWorkflow, saveWorkflow, validateWorkflow, WorkflowError, type WorkflowInput,
} from ".";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/platform/network", async original => ({
  ...await original<typeof import("@/lib/platform/network")>(), publicRequest: vi.fn(),
}));

const key = generateWebhookSecret();
const flow: WorkflowInput = {
  name: "Monitor", trigger: { type: "webhook" }, webhookSecret: key,
  steps: [{ type: "http", url: "https://example.com/ping", method: "GET" }],
};
let scope: string;

function deliver(id: string, body = "{}", age = 0, signingKey = key) {
  const seconds = String(Math.floor(Date.now() / 1000) - age);
  const tag = createHmac("sha256", signingKey).update([seconds, scope, id, body].join(".")).digest("hex");
  return receiveWebhook(scope, id, body, seconds, "sha256=" + tag);
}

beforeEach(() => {
  scope = randomUUID();
  vi.stubEnv("SWITCHYARD_STORE_URL", "");
  vi.mocked(publicRequest).mockResolvedValue({ status: 204, latencyMs: 1, hasHsts: false });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

describe("workflow trust boundaries", () => {
  it("discards stale deliveries before storage and invalid signatures before acquiring a write lock", async () => {
    const { id } = await saveWorkflow(scope, flow);
    const read = vi.spyOn(state, "readState");
    const write = vi.spyOn(state, "updateState");
    await expect(deliver(id, "{}", 301)).rejects.toMatchObject({ status: 401 });
    expect(read).not.toHaveBeenCalled();
    await expect(deliver(id, "{}", 0, generateWebhookSecret())).rejects.toMatchObject({ status: 401 });
    expect(read).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
    expect(publicRequest).not.toHaveBeenCalled();
  });

  it("rechecks the signing key after obtaining the lock", async () => {
    const { id } = await saveWorkflow(scope, flow);
    const snapshot = await state.readState("workflows", scope, () => []);
    await rotateWebhook(scope, id);
    // The preflight sees the previous key. The transaction sees the rotated key.
    vi.spyOn(state, "readState").mockResolvedValueOnce(snapshot);
    await expect(deliver(id)).rejects.toMatchObject({ status: 401 });
    expect(publicRequest).not.toHaveBeenCalled();
    expect(await runHistory(scope, id)).toEqual([]);
  });

  it("does not implicitly transfer webhook authority to an email forwarder", async () => {
    const { id } = await saveWorkflow(scope, flow);
    const from = "sales@example.com";
    const to = "intake@example.com";
    const changed = await saveWorkflow(scope, {
      name: flow.name, steps: flow.steps, trigger: { type: "email", address: to, allowedSenders: [from] },
    }, id);
    expect(changed.keyVersion).toBe(2);
    await expect(deliver(id, JSON.stringify({ from, to }))).rejects.toMatchObject({ status: 401 });
    expect(publicRequest).not.toHaveBeenCalled();
  });

  it.each(["__proto__", "prototype", "constructor"])("rejects signed nested %s properties before running", async name => {
    const { id } = await saveWorkflow(scope, flow);
    const raw = JSON.stringify({ nested: [{ [name]: { admin: true } }] });
    await expect(deliver(id, raw)).rejects.toThrow(WorkflowError);
    expect(publicRequest).not.toHaveBeenCalled();
    expect(await runHistory(scope, id)).toEqual([]);
  });

  it.each(["password", "apiKey", "refresh_token", "constructor", "prototype", "cookie", "sessionId", "switchyard_session"])(
    "prevents prompt templates from requesting protected field %s", async name => {
      const step = { type: "ai", localOnly: false, prompt: "Classify {{" + name + "}}", schema: { category: "string" } };
      await expect(dryRun({ ...flow, steps: [step] })).rejects.toThrow(WorkflowError);
    },
  );

  it.each(["Bearer private-value", "token=private-value", "API_KEY: private-value", "https://example.org/hooks/private-value",
    "switchyard_session=private-value"])(
    "prevents public names and branch comparisons from exposing %s", async input => {
      await expect(saveWorkflow(scope, { ...flow, name: input })).rejects.toThrow(WorkflowError);
      const condition = { type: "condition", field: "priority", equals: input, then: flow.steps, else: [] };
      expect(() => validateWorkflow({ ...flow, steps: [condition] })).toThrow(WorkflowError);
      expect(await listWorkflows(scope)).toEqual([]);
    },
  );

  it("prevents a live run from continuing to targets hidden by an edit", async () => {
    const { id } = await saveWorkflow(scope, flow);
    let rejected = false;
    vi.mocked(publicRequest).mockImplementationOnce(async () => {
      try { await saveWorkflow(scope, { ...flow, name: "Replacement" }, id); }
      catch (error) { rejected = error instanceof WorkflowError && error.status === 409; }
      return { status: 200, latencyMs: 1, hasHsts: false };
    });
    await runWorkflow(scope, id);
    expect(rejected).toBe(true);
    expect((await getWorkflow(scope, id)).name).toBe(flow.name);
    expect((await saveWorkflow(scope, { ...flow, name: "Replacement" }, id)).name).toBe("Replacement");
  });
});
