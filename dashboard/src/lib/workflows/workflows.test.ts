import { createHmac, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publicRequest } from "@/lib/platform/network";
import { infer } from "./ai";
import { execute, startRun } from "./engine";
import {
  deleteWorkflow, dryRun, generateWebhookSecret, getWorkflow, listWorkflows, receiveWebhook,
  rotateWebhook, runDueWorkflows, runHistory, runWorkflow, saveWorkflow, setPaused, validateWorkflow, WorkflowError,
  type WorkflowInput, type Step,
} from ".";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/platform/network", async original => ({
  ...await original<typeof import("@/lib/platform/network")>(), publicRequest: vi.fn(),
}));
vi.mock("./ai", () => ({ infer: vi.fn() }));

const secret = generateWebhookSecret();
const http: Step = { type: "http", method: "GET", url: "https://example.com/public" };
const recordStep: Step = { type: "internal", action: "record", field: "priority" };
const ai: Step = { type: "ai", localOnly: true, prompt: "Classify {{priority}}", schema: { urgent: "boolean" } };
const notice: Step = { type: "notification", url: "https://example.com/notify/PRIVATE", message: "New item" };
const definition: WorkflowInput = {
  name: "Order received", trigger: { type: "webhook" }, webhookSecret: secret, steps: [recordStep],
};
let scope: string;

beforeEach(() => {
  scope = randomUUID();
  vi.stubEnv("SWITCHYARD_STORE_URL", "");
  vi.mocked(publicRequest).mockResolvedValue({ status: 200, latencyMs: 17, hasHsts: false });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("workflow input", () => {
  it.each(["file:///etc/passwd", "http://127.1", "http://10.1.2.3", "http://169.254.169.254",
    "https://[fc00::1]", "https://[::1]", "https://name:pass@example.com"])("blocks %s in unselected branches", url => {
    expect(() => validateWorkflow({ ...definition, steps: [
      { type: "condition", field: "priority", equals: "1", then: [http], else: [{ ...notice, url }] },
    ] })).toThrow(WorkflowError);
  });

  it("bounds the tree and rejects commands, prototype keys and invalid schemas", () => {
    for (const steps of [[], Array(25).fill(http), [{ ...recordStep, action: "exec" }],
      [{ ...recordStep, field: "constructor" }], [{ ...http, headers: {} }],
      [{ ...ai, localOnly: "false" }], [{ ...ai, schema: JSON.parse('{"__proto__":"string"}') }],
      [{ ...ai, schema: { result: "text" } }]]) {
      expect(() => validateWorkflow({ ...definition, steps })).toThrow(WorkflowError);
    }
    expect(() => validateWorkflow({ ...definition, webhookSecret: "short" })).toThrow(WorkflowError);
    expect(() => validateWorkflow({ name: "Bad", trigger: { type: "cron", expression: "60 * * * *" }, steps: [http] })).toThrow(WorkflowError);
  });

  it("rejects wildcards, header injection and empty sender lists", () => {
    for (const allowedSenders of [[], ["*@example.com"], ["a@b.co\r\nBcc:x@y.com"]]) {
      expect(() => validateWorkflow({ ...definition,
        trigger: { type: "email", address: "ops@example.com", allowedSenders } })).toThrow(WorkflowError);
    }
  });
});

function request(id: string, body = "{}", offset = 0, key = secret) {
  const timestamp = String(Math.floor(Date.now() / 1000) + offset);
  const signature = "sha256=" + createHmac("sha256", key).update(`${timestamp}.${scope}.${id}.${body}`).digest("hex");
  return { body, timestamp, signature, send: () => receiveWebhook(scope, id, body, timestamp, signature) };
}

describe("signed deliveries", () => {
  it("binds raw bytes, scope and workflow, rejects skew, malformed signatures and races", async () => {
    const { id } = await saveWorkflow(scope, definition);
    const other = await saveWorkflow(scope, definition);
    const { send, signature, timestamp } = request(id);
    for (const reject of [
      () => receiveWebhook(scope, id, "{ }", timestamp, signature),
      () => receiveWebhook(scope, id, "{}", timestamp, signature.slice(0, -1)),
      () => receiveWebhook(scope, other.id, "{}", timestamp, signature),
      () => receiveWebhook("unknown", id, "{}", timestamp, signature),
      request(id, "{}", -301).send, request(id, "{}", 301).send,
    ]) await expect(reject()).rejects.toMatchObject({ status: 401 });
    const results = await Promise.allSettled([send(), send()]);
    expect(results.map(item => item.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await runHistory(scope, id)).toHaveLength(1);
    await expect(send()).rejects.toMatchObject({ status: 401 });
  });

  it("disables the previous key immediately and never returns the replacement", async () => {
    const { id } = await saveWorkflow(scope, definition);
    const replacement = generateWebhookSecret();
    const updated = await rotateWebhook(scope, id, replacement);
    expect(updated.keyVersion).toBe(2);
    expect(JSON.stringify(updated)).not.toContain(replacement);
    await expect(request(id).send()).rejects.toMatchObject({ status: 401 });
    await expect(request(id, "{}", 0, replacement).send()).resolves.toMatchObject({ status: "succeeded" });
    expect((await rotateWebhook(scope, id)).keyVersion).toBe(3);
  });

  it("checks both exact addresses in the signed email envelope", async () => {
    const { id } = await saveWorkflow(scope, { ...definition,
      trigger: { type: "email", address: "orders@example.com", allowedSenders: ["team@example.org"] } });
    const deliver = (from: string, to: string) => request(id, JSON.stringify({ from, to })).send();
    await expect(deliver("team@example.org.bad", "orders@example.com")).rejects.toMatchObject({ status: 401 });
    await expect(deliver("team@example.org", "billing@example.com")).rejects.toMatchObject({ status: 401 });
    await expect(deliver("Team@EXAMPLE.ORG", "orders@example.com")).resolves.toMatchObject({ status: "succeeded" });
  });
});

describe("execution and history", () => {
  it("prevents old prompt templates from forwarding session credentials", async () => {
    vi.mocked(infer).mockResolvedValue({ urgent: true });
    const step = { ...ai, localOnly: false, prompt: "{{priority}} {{cookie}} {{switchyard_session}}" };
    await execute(startRun("saved", false), [step], { priority: "high", cookie: "secret-value", switchyard_session: "sealed" });
    expect(infer).toHaveBeenCalledWith(step, "high  ");
  });

  it("records both branches during simulation without sending or echoing sensitive inputs", async () => {
    const input = { ...definition, steps: [recordStep,
      { type: "condition", field: "recorded", equals: "high", then: [ai, notice], else: [http] }] };
    const run = await dryRun(input, { priority: "high", password: "private-value" });
    expect(run.steps.map(step => step.status)).toEqual(["simulated", "simulated", "simulated", "simulated", "skipped"]);
    const { id } = await saveWorkflow(scope, input);
    await runWorkflow(scope, id, { priority: "high" }, true);
    const serialized = JSON.stringify([run, await listWorkflows(scope), await getWorkflow(scope, id), await runHistory(scope, id)]);
    for (const value of ["private-value", secret, "PRIVATE", "Classify", "New item"]) expect(serialized).not.toContain(value);
    expect(publicRequest).not.toHaveBeenCalled();
    expect(infer).not.toHaveBeenCalled();
  });

  it("evaluates AI output, limiting egress to the configured notification", async () => {
    vi.mocked(infer).mockResolvedValue({ urgent: true });
    const { id } = await saveWorkflow(scope, { ...definition, steps: [ai,
      { type: "condition", field: "urgent", equals: "true", then: [notice], else: [http] }] });
    const run = await runWorkflow(scope, id, { priority: "confidential" });
    expect(infer).toHaveBeenCalledWith(ai, "Classify confidential");
    expect(publicRequest).toHaveBeenCalledExactlyOnceWith(notice.url, { method: "POST", body: '{"message":"New item"}' });
    expect(run.steps.map(step => step.status)).toEqual(["succeeded", "succeeded", "succeeded", "skipped"]);
    expect(JSON.stringify(run)).not.toContain("confidential");
  });

  it("keeps local results on the local adapter even in later steps", async () => {
    vi.mocked(infer).mockResolvedValue({ urgent: true });
    const { id } = await saveWorkflow(scope, { ...definition, steps: [ai, { ...ai, prompt: "{{urgent}}", localOnly: false }] });
    await runWorkflow(scope, id);
    expect(infer).toHaveBeenLastCalledWith(expect.objectContaining({ localOnly: true }), "true");
  });

  it("shows live status, stops on failure and redacts exception messages", async () => {
    const { id } = await saveWorkflow(scope, { ...definition, steps: [http, notice] });
    let live: string | undefined;
    vi.mocked(publicRequest).mockImplementationOnce(async () => {
      live = (await runHistory(scope, id))[0].steps[0].status;
      throw new Error("upstream-token");
    });
    const run = await runWorkflow(scope, id);
    expect(live).toBe("running");
    expect(run.status).toBe("failed");
    expect(run.steps.map(step => step.status)).toEqual(["failed", "skipped"]);
    expect(run.steps.every(step => step.durationMs >= 0)).toBe(true);
    expect(JSON.stringify(await runHistory(scope, id))).not.toContain("upstream-token");
    expect(publicRequest).toHaveBeenCalledOnce();
  });

  it("isolates accounts, supports edit/delete and limits the history to twenty runs", async () => {
    const { id } = await saveWorkflow(scope, definition);
    await expect(getWorkflow("other", id)).rejects.toMatchObject({ status: 404 });
    expect(await saveWorkflow(scope, { ...definition, name: "Edited" }, id)).toMatchObject({ name: "Edited", id });
    for (let i = 0; i < 21; i++) await runWorkflow(scope, id);
    expect(await runHistory(scope, id)).toHaveLength(20);
    await deleteWorkflow(scope, id);
    expect(await listWorkflows(scope)).toEqual([]);
  });

  it("pausing mid-run prevents later sends", async () => {
    const { id } = await saveWorkflow(scope, { ...definition, steps: [http, notice] });
    vi.mocked(publicRequest).mockImplementationOnce(async () => {
      await setPaused(scope, id, true);
      return { status: 204, latencyMs: 1, hasHsts: false };
    });
    expect((await runWorkflow(scope, id)).steps[1].status).toBe("skipped");
    expect(publicRequest).toHaveBeenCalledOnce();
    await expect(runWorkflow(scope, id)).rejects.toMatchObject({ status: 409 });
    await expect(runWorkflow(scope, id, {}, true)).resolves.toMatchObject({ status: "succeeded" });
  });

  it("advances cron once per due time and skips paused time", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T07:59:15Z"));
    const { id, nextRun } = await saveWorkflow(scope, {
      name: "Daily", trigger: { type: "cron", expression: "0 8 * * *" }, steps: [recordStep],
    });
    expect(nextRun).toBe("2026-01-01T08:00:00.000Z");
    vi.advanceTimersByTime(60000);
    const runs = await Promise.all([runDueWorkflows(scope), runDueWorkflows(scope)]);
    expect(runs.flat()).toHaveLength(1);
    await setPaused(scope, id, true);
    vi.advanceTimersByTime(86400000);
    expect(await runDueWorkflows(scope)).toEqual([]);
    expect((await setPaused(scope, id, false)).nextRun).toBe("2026-01-03T08:00:00.000Z");
  });
});
