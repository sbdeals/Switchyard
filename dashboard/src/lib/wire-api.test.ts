import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as status } from "../app/api/compute-router/status/route";
import { POST as preview } from "../app/api/compute-router/route-preview/route";
import { POST as replay } from "../app/api/wires/dlq/[envelopeId]/replay/route";
import { POST as ingest } from "../app/api/wires/ingest/route";
import { GET as traces } from "../app/api/wires/traces/route";
import { proxy } from "../proxy";
import { getComputeRouter, resetComputeRouter } from "./compute-router";
import { sealSession, SESSION_COOKIE } from "./session";
import { resetWireBusStore } from "./wire-bus";

vi.mock("server-only", () => ({}));

const origin = "https://dashboard.test";
const projectId = "office";
const environmentId = "prod";
const envelope = {
  version: 1, schema: "document@1", graphRevision: "g7", id: "doc-1",
  traceId: "a".repeat(32), spanId: "b".repeat(16), idempotencyKey: "mail-1",
  occurredAt: "2026-12-25T14:00:00Z", dataClass: "restricted-pii",
  scope: { tenantId: "spoofed", projectId, environmentId },
  payload: { apiKey: "sensitive-canary", ssn: "123-45-6789", amount: 50 },
  provenance: { sourceEventId: "received:1", sourceNodeId: "inbox", parentEnvelopeIds: [], trust: "data-only" },
};
const routing = { preferredWorkerKind: "cloud-openai", estimatedCostMicroUsd: 7 };
const ingestion = { projectId, wireId: "mail", targetNodeId: "status", envelope, ...routing };
const policy = { projectId, dataClass: "restricted-pii", ...routing };
const replayPath = "wires/dlq/doc-1/replay";
const replayOne = (request: Request) => replay(request, { params: Promise.resolve({ envelopeId: "doc-1" }) });
const writes = [
  { path: "wires/ingest", handler: ingest, body: ingestion },
  { path: replayPath, handler: replayOne, body: { projectId } },
  { path: "compute-router/route-preview", handler: preview, body: policy },
];
const reads = [
  { path: "wires/traces?projectId=office", handler: traces, body: undefined },
  { path: "compute-router/status?projectId=office", handler: status, body: undefined },
];

function cookie(account = "owner") {
  return `${SESSION_COOKIE}=${sealSession({ dokployCookie: `user=${account}`, email: "owner@example.test" })}`;
}

function req(path: string, body?: unknown, session = cookie(), headers: Record<string, string> = { origin }) {
  return new Request(`${origin}/api/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", ...(session ? { cookie: session } : {}), ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function check(response: Response, expected = 200) {
  expect(response.status).toBe(expected);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const text = await response.text();
  expect(text).not.toMatch(/sensitive-canary|123-45-6789|owner@example\.test|user=owner|spoofed/);
  return JSON.parse(text);
}

const workspace = (id: string, env = environmentId) => [{
  projectId: id, env: "PASSWORD=sensitive-canary", environments: [{ environmentId: env }],
}];
const dokploy = vi.fn();
let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "wire-api-"));
  vi.stubEnv("SWITCHYARD_WIRE_BUS_DIR", directory);
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-session-secret");
  vi.stubEnv("SWITCHYARD_WIRE_BUS_SECRET", "test-wire-secret");
  vi.stubEnv("SWITCHYARD_COMPUTE_BUDGET_MICRO_USD", "100");
  resetComputeRouter();
  getComputeRouter().heartbeat("cloud-openai");
  dokploy.mockReset().mockImplementation((url: string, init: RequestInit) => {
    if (!url.endsWith("/api/project.all")) throw new Error("Unexpected network request");
    const user = new Headers(init.headers).get("cookie");
    if (user === "user=owner") return Response.json(workspace(projectId));
    if (user === "user=other") return Response.json(workspace("another"));
    return new Response("sensitive-canary", { status: 401 });
  });
  vi.stubGlobal("fetch", dokploy);
});

afterEach(() => {
  resetWireBusStore();
  resetComputeRouter();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe.each([...writes, ...reads])("$path authorization", ({ path, handler, body }) => {
  it("rejects missing, forged and upstream-revoked sessions", async () => {
    await check(await handler(req(path, body, "")), 401);
    await check(await handler(req(path, body, "switchyard_session=forged")), 401);
    expect(dokploy).not.toHaveBeenCalled();
    await check(await handler(req(path, body, cookie("revoked"))), 401);
    expect(dokploy).toHaveBeenCalledOnce();
    expect(readdirSync(directory)).toEqual([]);
  });

  it("isolates projects and fails closed without forwarding upstream errors", async () => {
    await check(await handler(req(path, body, cookie("other"))), 403);
    dokploy.mockResolvedValueOnce(new Response("sensitive-canary", { status: 503 }));
    await check(await handler(req(path, body)), 503);
    expect(readdirSync(directory)).toEqual([]);
  });

  it("is also covered by the proxy session gate", async () => {
    await check(proxy(new NextRequest(req(path, body, ""))), 401);
  });
});

describe.each(writes)("$path browser mutation gate", ({ path, handler, body }) => {
  it.each<Record<string, string>>([
    {}, { origin: "null" }, { origin: "https://other.test" }, { "sec-fetch-site": "none" },
    { origin, "sec-fetch-site": "cross-site" }, { origin, "sec-fetch-site": "same-site" },
    { origin: "invalid", "sec-fetch-site": "same-origin" },
  ])("refuses %j in proxy and handler before reading the body", async (headers) => {
    const request = req(path, body, cookie(), headers);
    await check(await handler(request), 403);
    expect(request.bodyUsed).toBe(false);
    expect(dokploy).not.toHaveBeenCalled();
    await check(proxy(new NextRequest(request)), 403);
  });
});

describe("wire delivery, DLQ and authorization changes", () => {
  it("routes one redacted public delivery per key even for concurrent requests", async () => {
    const body = { ...ingestion, projectId: undefined, envelope: { ...envelope, dataClass: "public" } };
    const results = await Promise.all([1, 2].map(async () => check(await ingest(req("wires/ingest", body)))));
    expect(results.filter((result) => result.committed)).toHaveLength(1);
    expect(results.filter((result) => result.duplicate)).toHaveLength(1);
    for (const { trace } of results) {
      expect(trace.hops.at(-1)).toMatchObject({ status: "succeeded", locality: "cloud", workerKind: "cloud-openai" });
      expect(trace.envelope.payload).toEqual({ amount: 50, ssn: "[REDACTED]" });
    }
    expect(getComputeRouter().getStatus().budget).toMatchObject({
      reservedMicroUsd: 0, spentMicroUsd: 7, remainingMicroUsd: 93,
    });
  });

  it("binds the tenant, redacts, filters and rechecks privacy and receipts on replay", async () => {
    const first = await check(await ingest(req("wires/ingest", ingestion)));
    expect(first).toMatchObject({
      committed: false, duplicate: false,
      trace: { status: "dead_lettered", envelope: {
        scope: { tenantId: projectId, projectId, environmentId },
        redaction: { omitted: ["/apiKey"], masked: ["/ssn"] },
      } },
      deadLetter: { status: "pending", code: "LOCAL_COMPUTE_UNAVAILABLE", attempt: 1 },
    });
    const duplicate = await check(await ingest(req("wires/ingest", ingestion)));
    expect(duplicate.duplicate).toBe(true);
    const filtered = "wires/traces?projectId=office&status=dead_lettered&wireId=mail&dataClass=restricted-pii&limit=1";
    expect(await check(await traces(req(filtered)))).toMatchObject({
      traces: [first.trace], deadLetters: [first.deadLetter], summary: { total: 1, pending: 1, succeeded: 0 },
    });
    const retry = await check(await replayOne(req(replayPath, { projectId, dataClass: "public", ...routing })));
    expect(retry.deadLetter).toMatchObject({ status: "pending", attempt: 2, code: "LOCAL_COMPUTE_UNAVAILABLE" });
    expect(retry.trace.envelope.provenance.replayOfSpanId).toBe(envelope.spanId);
    getComputeRouter().heartbeat("local-ollama");
    const success = await check(await replayOne(req(replayPath, { projectId })));
    expect(success.trace.envelope.provenance.replayOfSpanId).toBe(retry.trace.envelope.spanId);
    expect(success.trace.envelope.spanId).not.toBe(retry.trace.envelope.spanId);
    expect(success.trace.hops.at(-1)).toMatchObject({ status: "succeeded", locality: "local" });
    expect(success.committed).toBe(true);
    const again = await check(await replayOne(req(replayPath, { projectId })));
    expect(again).toMatchObject({ committed: false, skipped: true });
    expect((await check(await traces(req(filtered)))).traces).toEqual([]);
    expect((await check(await traces(req(reads[0].path)))).summary).toMatchObject({ total: 1, pending: 0, succeeded: 1 });
    expect(getComputeRouter().getStatus().budget.spentMicroUsd).toBe(7);
  });

  it("immediately excludes a revoked environment from reads, ingestion and replay", async () => {
    await check(await ingest(req("wires/ingest", ingestion)));
    dokploy.mockImplementation(() => Response.json(workspace(projectId, "dev")));
    expect(await check(await traces(req(reads[0].path)))).toMatchObject({
      traces: [], deadLetters: [], summary: { total: 0, pending: 0 },
    });
    await check(await ingest(req("wires/ingest", ingestion)), 403);
    await check(await replayOne(req(replayPath, { projectId })), 403);
    const collision = { ...envelope, scope: { ...envelope.scope, environmentId: "dev" } };
    await check(await ingest(req("wires/ingest", { ...ingestion, envelope: collision })), 403);
  });

  it("rejects malformed, over-limit or mismatched input without storage", async () => {
    await check(await ingest(req("wires/ingest", { ...ingestion, projectId: "different" })), 403);
    for (const body of [
      "sensitive-canary", null, [], { ...ingestion, envelope: { ...envelope, traceId: "0".repeat(32) } },
      { ...ingestion, envelope: { ...envelope, schema: "sensitive-canary" } },
      { ...ingestion, estimatedCostMicroUsd: 0.1 },
    ]) await check(await ingest(req("wires/ingest", body)), 400);
    await check(await ingest(req("wires/ingest", { text: "x".repeat(128 * 1024) })), 413);
    for (const filter of ["status=invalid", "dataClass=unknown", "wireId=../a", "limit=-1", "limit=101"]) {
      await check(await traces(req(reads[0].path + "&" + filter)), 400);
    }
    expect(readdirSync(directory)).toEqual([]);
  });
});

describe("compute telemetry and policy preview", () => {
  it("previews policy and budget outcomes without touching slots or funds", async () => {
    const view = async () => check(await status(req("compute-router/status")));
    const before = await view();
    expect(before.policy.localOnly).toEqual(["private", "restricted-pii"]);
    expect(JSON.stringify(before)).not.toContain("endpoint");
    const predict = async (body: unknown) => check(await preview(req(writes[2].path, body, cookie(), { "sec-fetch-site": "same-origin" })));
    expect(await predict(policy)).toMatchObject({ allowed: false, code: "LOCAL_COMPUTE_UNAVAILABLE" });
    expect(await predict({ ...policy, dataClass: "public" })).toMatchObject({
      allowed: true, worker: { kind: "cloud-openai", locality: "cloud" },
    });
    expect(await predict({ ...policy, dataClass: "internal", estimatedCostMicroUsd: before.budget.remainingMicroUsd + 1 }))
      .toMatchObject({ allowed: false, code: "BUDGET_EXCEEDED" });
    expect(await view()).toEqual(before);
  });

  it("requires workspace membership even without a project selector and rejects bad inputs", async () => {
    for (const value of [-1, 1.1, "1", Number.MAX_SAFE_INTEGER + 1]) {
      await check(await preview(req(writes[2].path, { ...policy, estimatedCostMicroUsd: value })), 400);
    }
    await check(await preview(req(writes[2].path, { ...policy, preferredWorkerKind: "sensitive-canary" })), 400);
    await check(await preview(req(writes[2].path + "?projectId=another", { dataClass: "public", ...routing })), 403);
    await check(await preview(req(writes[2].path + "?projectId=another", policy)), 403);
    dokploy.mockResolvedValueOnce(Response.json([]));
    await check(await preview(req(writes[2].path, { dataClass: "public", ...routing })), 403);
  });
});
