import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { sealSession } from "@/lib/session";
import { GET as snapshot } from "@/app/api/dr-backups/route";
import { POST as schedule, DELETE as remove } from "@/app/api/dr-backups/schedules/route";
import { POST as rotate } from "@/app/api/dr-backups/rotations/route";
import { POST as verify } from "@/app/api/dr-backups/pitr/route";
import type { RecoverySnapshot } from "./types";

const origin = "https://dashboard.test";
const upstream = vi.fn();
const identity = { role: "owner", organizationId: "org", userId: "" };
let cookie: string;

// Exercise the real session seal, role checks, handler and in-process storage.
// Only the upstream Dokploy responses are replaced.
beforeEach(() => {
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-recovery-session-key");
  vi.stubEnv("SWITCHYARD_STORE_URL", "");
  identity.role = "owner";
  identity.organizationId = "org";
  identity.userId = randomUUID();
  cookie = "switchyard_session=" + sealSession({
    dokployCookie: "dokploy=alice", email: identity.userId + "@example.test",
  });
  vi.stubGlobal("fetch", upstream);
  upstream.mockReset().mockImplementation(async (url: string, options: RequestInit) => {
    if (new Headers(options.headers).get("cookie") !== "dokploy=alice") throw new Error("Wrong credentials");
    if (url.endsWith("/api/project.all")) return Response.json([]);
    if (url.endsWith("/api/user.get")) return Response.json(identity);
    throw new Error("Unexpected upstream request");
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function request(path = "", method = "GET", body?: unknown) {
  return new Request(origin + "/api/dr-backups" + path, {
    method,
    headers: { origin, cookie, "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function read(query = ""): Promise<RecoverySnapshot> {
  const response = await snapshot(request(query));
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  return response.json();
}

const scheduleInput = { kind: "postgres", target: "inventory", keep: 7, enabled: true, cron: "0 1 * * *" };
const rotationInput = { name: "BACKUP_SIGNING", action: "generate" };
const targetTime = "2026-04-23T01:00:00Z";
const restoreInput = {
  kind: "redis", targetTime, availableBytes: 128,
  chain: [{
    id: "base", type: "snapshot", parentId: null, start: targetTime, end: targetTime,
    bytes: 100, sha256: "a".repeat(64), observedSha256: "a".repeat(64),
  }],
};
const mutations = [
  { method: "POST", path: "/schedules", body: scheduleInput, run: schedule },
  { method: "DELETE", path: "/schedules?id=missing", body: undefined, run: remove },
  { method: "POST", path: "/rotations", body: rotationInput, run: rotate },
  { method: "POST", path: "/pitr", body: restoreInput, run: verify },
];

describe("recovery access", () => {
  it.each([...mutations, { method: "GET", path: "", body: undefined, run: snapshot }])(
    "protects $method $path on every request", async ({ method, path, body, run }) => {
      const forged = request(path, method, body);
      forged.headers.set("cookie", "switchyard_session=forged");
      expect((await run(forged)).status).toBe(401);
      expect(upstream).not.toHaveBeenCalled();

      await read();
      identity.role = "member";
      const denied = request(path, method, body);
      denied.headers.set("x-role", "owner");
      expect((await run(denied)).status).toBe(403);
      identity.role = "admin";
      expect((await read()).audit).toEqual([]);
    },
  );

  it.each(mutations)("requires same-origin evidence on $method $path", async ({ path, method, body, run }) => {
    const withoutOrigin = request(path, method, body);
    withoutOrigin.headers.delete("origin");
    expect((await run(withoutOrigin)).status).toBe(403);
    const foreign = request(path, method, body);
    foreign.headers.set("origin", "https://other.test");
    expect((await run(foreign)).status).toBe(403);
    expect((await read()).audit).toEqual([]);
  });

  it("hides session and backend diagnostics", async () => {
    upstream.mockResolvedValueOnce(new Response("TOKEN=confidential", { status: 500 }));
    const response = await snapshot(request());
    expect(response.status).toBe(503);
    expect(await response.text()).not.toMatch(/confidential|dokploy=alice|test-recovery-session-key/);
  });
});

describe("recovery routes", () => {
  it("creates and updates schedules, isolates IDs by account and rejects ambiguous deletes", async () => {
    const created = await schedule(request("/schedules", "POST", scheduleInput));
    expect(created.status).toBe(200);
    const { id } = await created.json();
    const changed = await schedule(request("/schedules", "POST", { ...scheduleInput, id, enabled: false }));
    expect(await changed.json()).toMatchObject({ id, enabled: false, nextRun: null });

    const path = "/schedules?id=" + encodeURIComponent(id);
    identity.organizationId = "another";
    expect((await read()).schedules).toEqual([]);
    expect((await remove(request(path, "DELETE"))).status).toBe(400);
    identity.organizationId = "org";
    const owner = identity.userId;
    identity.userId = randomUUID();
    expect((await read()).schedules).toEqual([]);
    expect((await remove(request(path, "DELETE"))).status).toBe(400);
    identity.userId = owner;
    expect((await remove(request(path + "&id=other", "DELETE"))).status).toBe(400);
    expect((await read()).schedules).toHaveLength(1);
    expect(await (await remove(request(path, "DELETE"))).json()).toEqual({ deleted: true });
    expect((await read()).schedules).toEqual([]);
  });

  it("returns only rotation metadata, verifies the audit chain before filtering and omits secret values", async () => {
    const result = await rotate(request("/rotations", "POST", rotationInput));
    expect(result.status).toBe(200);
    const status = await result.json();
    expect(status).toEqual({
      name: rotationInput.name, stage: "generated", activeVersion: expect.any(Number), updatedAt: expect.any(String),
    });
    await schedule(request("/schedules", "POST", scheduleInput));
    const data = await read("?query=signing&outcome=success&action=rotation.generate");
    expect(data.scope).toMatch(/^[a-f0-9]{64}$/);
    expect(data.rotations).toEqual([status]);
    expect(data.auditIntact).toBe(true);
    expect(data.audit).toEqual([expect.objectContaining({
      actor: data.scope, action: "rotation.generate", outcome: "success",
    })]);
    expect(JSON.stringify(data)).not.toMatch(/dokploy=alice|test-recovery-session-key|ciphertext|wrappedKey|envelope/);
  });

  it("reports insufficient restore space without returning manifest content", async () => {
    for (const availableBytes of [128, 110]) {
      const response = await verify(request("/pitr", "POST", { ...restoreInput, availableBytes }));
      expect(response.status).toBe(200);
      const report = await response.json();
      expect(report).toMatchObject({ dryRun: true, ready: availableBytes >= 120, requiredBytes: 120, segments: 1 });
      expect(JSON.stringify(report)).not.toContain(restoreInput.chain[0].sha256);
    }
    expect((await read()).schedules).toEqual([]);
  });

  it("rejects unexpected fields, unsafe identifiers and malformed JSON without echoing them", async () => {
    const responses = [
      await rotate(request("/rotations", "POST", { ...rotationInput, secret: "sensitive-value" })),
      await rotate(request("/rotations", "POST", '{"name":"sensitive-value"')),
      await schedule(request("/schedules", "POST", { ...scheduleInput, target: "../../sensitive-value" })),
      await snapshot(request("?scope=sensitive-value")),
      await verify(request("/pitr?scope=sensitive-value", "POST", restoreInput)),
      await verify(request("/pitr", "POST", '{"__proto__":{"token":"sensitive-value"}}')),
    ];
    for (const response of responses) {
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain("sensitive-value");
    }
    const data = await read();
    expect(data.rotations).toEqual([]);
    expect(data.schedules).toEqual([]);
    expect(JSON.stringify(data)).not.toContain("sensitive-value");
  });
});
