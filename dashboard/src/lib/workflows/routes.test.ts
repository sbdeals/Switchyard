import { createHmac, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sealSession, SESSION_COOKIE } from "@/lib/session";
import { GET as list, POST as create } from "@/app/api/workflows/route";
import { GET as detail, PUT as edit, DELETE as remove } from "@/app/api/workflows/[id]/route";
import { POST as simulate } from "@/app/api/workflows/dry-run/route";
import { POST as pause } from "@/app/api/workflows/[id]/pause/route";
import { POST as resume } from "@/app/api/workflows/[id]/resume/route";
import { POST as rotate } from "@/app/api/workflows/[id]/rotate/route";
import { POST as run } from "@/app/api/workflows/[id]/run/route";
import { GET as history } from "@/app/api/workflows/[id]/runs/route";
import { POST as webhook } from "@/app/api/workflows/[id]/webhook/route";
import type { WorkflowContext } from "@/app/api/workflows/management";

vi.mock("server-only", () => ({}));

const origin = "https://dashboard.test";
const root = origin + "/api/workflows";
const secret = "private-signing-key-".repeat(2);
const workflow = {
  name: "Daily reminders",
  trigger: { type: "webhook" },
  webhookSecret: secret,
  steps: [{ type: "internal", action: "record", field: "name" }],
};
const context = (id: string) => ({ params: Promise.resolve({ id }) });
let role: string;
let userId: string;
let cookie: string;

beforeEach(() => {
  role = "admin";
  userId = randomUUID();
  vi.stubEnv("SWITCHYARD_STORE_URL", "");
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "workflow-route-test-only");
  cookie = SESSION_COOKIE + "=" + sealSession({ email: userId + "@example.test", dokployCookie: "test=user" });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (new Headers(init.headers).get("cookie") !== "test=user") throw new Error("Unexpected cookie");
    if (url.endsWith("/api/project.all")) return Response.json([]);
    if (url.endsWith("/api/user.get")) return Response.json({ role, userId, organizationId: "org" });
    throw new Error("Unexpected request");
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function request(path = "", method = "GET", body?: unknown, headers: Record<string, string> = {}) {
  return new Request(root + path, {
    method, headers: { cookie, origin, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function saved() {
  const response = await create(request("", "POST", workflow));
  expect(response.status).toBe(201);
  const item = await response.json();
  expect(JSON.stringify(item)).not.toContain(secret);
  const result = await list(request());
  expect(result.headers.get("cache-control")).toContain("no-store");
  const { scope, workflows } = await result.json();
  expect(scope).toMatch(/^[a-f0-9]{64}$/);
  expect(workflows).toEqual([item]);
  return { scope, id: item.id as string, ctx: context(item.id) };
}

interface Endpoint {
  name: string;
  method: string;
  handler: (request: Request, context: WorkflowContext) => Promise<Response>;
}

const endpoints: Endpoint[] = [
  { name: "list", method: "GET", handler: list },
  { name: "detail", method: "GET", handler: detail },
  { name: "history", method: "GET", handler: history },
  { name: "create", method: "POST", handler: create },
  { name: "edit", method: "PUT", handler: edit },
  { name: "delete", method: "DELETE", handler: remove },
  { name: "pause", method: "POST", handler: pause },
  { name: "resume", method: "POST", handler: resume },
  { name: "rotate", method: "POST", handler: rotate },
  { name: "run", method: "POST", handler: run },
  { name: "simulate", method: "POST", handler: simulate },
];

describe("Workflow management", () => {
  it.each(endpoints)("checks a live privileged role before $name", async ({ method, handler }) => {
    const ctx = context(randomUUID());
    expect((await handler(request("", method, undefined, { cookie: "forged" }), ctx)).status).toBe(401);
    role = "member";
    expect((await handler(request("", method), ctx)).status).toBe(403);
    role = "admin";
    if (method !== "GET") {
      expect((await handler(request("", method, undefined, { origin: "https://other.test" }), ctx)).status).toBe(403);
    }
  });

  it("isolates reads and updates by verified account and ignores client scope selectors", async () => {
    const { scope, id, ctx } = await saved();
    const path = "/" + id;
    const updated = await edit(request(path, "PUT", { ...workflow, name: "New name" }), ctx);
    expect(await updated.json()).toMatchObject({ id, name: "New name" });
    expect(await (await pause(request(path + "/pause", "POST"), ctx)).json()).toMatchObject({ paused: true });
    expect(await (await resume(request(path + "/resume", "POST"), ctx)).json()).toMatchObject({ paused: false });
    const owner = userId;
    userId = randomUUID();
    expect((await detail(request(path + "?scope=" + scope), ctx)).status).toBe(404);
    expect((await remove(request(path, "DELETE"), ctx)).status).toBe(404);
    userId = owner;
    expect((await detail(request(path), ctx)).status).toBe(200);
    expect(await (await remove(request(path, "DELETE"), ctx)).json()).toEqual({ deleted: true });
    expect((await detail(request(path), ctx)).status).toBe(404);
  });

  it("validates both run modes and keeps traces and history free of inputs", async () => {
    const { id, ctx } = await saved();
    const payload = { name: "private-payload" };
    const draft = await simulate(request("/dry-run", "POST", { workflow, payload }));
    expect(await draft.json()).toMatchObject({ dryRun: true, steps: [{ status: "simulated" }] });
    for (const invalid of [{}, { dryRun: "false" }, { dryrun: true }, { dryRun: false, scope: "other" }]) {
      expect((await run(request("/" + id + "/run", "POST", invalid), ctx)).status).toBe(400);
    }
    for (const dryRun of [true, false]) {
      const response = await run(request("/" + id + "/run", "POST", { dryRun, payload }), ctx);
      expect(await response.json()).toMatchObject({ dryRun, status: "succeeded", payload: "[redacted]" });
    }
    const records = await (await history(request("/" + id + "/runs"), ctx)).json();
    expect(records).toHaveLength(2);
    expect(JSON.stringify(records)).not.toContain(payload.name);
    expect(JSON.stringify(records)).not.toContain(secret);
  });

  it("rejects private targets, unsafe identifiers and unexpected request fields", async () => {
    const steps = [{ type: "http", method: "GET", url: "http://169.254.169.254/" + secret }];
    const rejected = await create(request("", "POST", { ...workflow, steps }));
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).not.toContain(secret);
    expect((await detail(request(), context("../webhook"))).status).toBe(400);
    const poisoned = JSON.parse('{"__proto__":{"admin":true}}');
    expect((await create(request("", "POST", { ...workflow, ...poisoned }))).status).toBe(400);
  });
});

describe("Machine-only webhook", () => {
  const body = '{ "name": "private-payload" }';
  function signed(scope: string, id: string, options: {
    key?: string;
    headers?: Record<string, string>;
    original?: string;
    sent?: BodyInit;
    age?: number;
  } = {}) {
    const timestamp = String(Math.floor(Date.now() / 1000) - (options.age ?? 0));
    const original = options.original ?? body;
    const signature = createHmac("sha256", options.key ?? secret)
      .update([timestamp, scope, id, original].join(".")).digest("hex");
    return new Request(root + "/" + id + "/webhook?scope=" + scope, {
      method: "POST", body: options.sent ?? original,
      headers: { "content-type": "application/json", "x-switchyard-timestamp": timestamp,
        "x-switchyard-signature": "sha256=" + signature, ...options.headers },
    });
  }

  it("uses the original signed bytes once and never exposes history or credentials", async () => {
    const { scope, id, ctx } = await saved();
    const valid = signed(scope, id);
    const replay = valid.clone();
    for (const sent of [JSON.stringify(JSON.parse(body)), "\uFEFF" + body]) {
      expect((await webhook(signed(scope, id, { sent }), ctx)).status).toBe(401);
    }
    const accepted = await webhook(valid, ctx);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ accepted: true });
    expect((await webhook(replay, ctx)).status).toBe(401);
    const records = await (await history(request("/" + id + "/runs"), ctx)).json();
    expect(records).toHaveLength(1);
    expect(JSON.stringify(records)).not.toContain("private-payload");
  });

  it("refuses browser authority and keeps missing IDs indistinguishable from bad signatures", async () => {
    const { scope, id, ctx } = await saved();
    for (const header of ["cookie", "origin", "next-action", "sec-fetch-site"]) {
      const headers = { [header]: header === "cookie" ? cookie : origin };
      const response = await webhook(signed(scope, id, { headers }), ctx);
      expect(response.status).toBe(401);
    }
    const missing = randomUUID();
    const denied = await webhook(signed(scope, id, { key: "wrong-key" }), ctx);
    const unknown = await webhook(signed(scope, missing), context(missing));
    expect(denied.status).toBe(401);
    expect(unknown.status).toBe(denied.status);
    expect(await unknown.text()).toBe(await denied.text());
    expect(await (await history(request("/" + id + "/runs"), ctx)).json()).toEqual([]);
  });

  it("invalidates old signatures immediately on rotation", async () => {
    const { scope, id, ctx } = await saved();
    const next = "second-key-".repeat(4);
    const response = await rotate(request("/" + id + "/rotate", "POST", { webhookSecret: next }), ctx);
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain(next);
    expect((await webhook(signed(scope, id), ctx)).status).toBe(401);
    expect((await webhook(signed(scope, id, { key: next }), ctx)).status).toBe(200);
  });

  it("rejects malformed UTF-8, large bodies, stale and future deliveries", async () => {
    const { scope, id, ctx } = await saved();
    for (const sent of [new Uint8Array([255]), "x".repeat(128 * 1024 + 1)]) {
      expect((await webhook(signed(scope, id, { sent }), ctx)).status).toBe(400);
    }
    for (const age of [310, -310]) {
      expect((await webhook(signed(scope, id, { age }), ctx)).status).toBe(401);
    }
    expect(await (await history(request("/" + id + "/runs"), ctx)).json()).toEqual([]);
  });

  it("requires a valid signed envelope and allowed sender on email routes", async () => {
    const { scope, id, ctx } = await saved();
    const to = "bookings@example.test";
    const from = "owner@example.test";
    const trigger = { type: "email", address: to, allowedSenders: [from] };
    expect((await edit(request("/" + id, "PUT", { ...workflow, trigger }), ctx)).status).toBe(200);
    for (const envelope of [{ to, from: "other@example.test" }, { to: "other@example.test", from }]) {
      expect((await webhook(signed(scope, id, { original: JSON.stringify(envelope) }), ctx)).status).toBe(401);
    }
    const original = JSON.stringify({ to, from });
    expect((await webhook(signed(scope, id, { original }), ctx)).status).toBe(200);
  });
});
