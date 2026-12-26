import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sealSession, SESSION_COOKIE, SESSION_MAX_AGE } from "../session";
import { listLocalPostgres } from "../dokploy";
import { POST } from "../../app/api/flowprint/route";
import { MAX_EVENTS } from "./types";

// Keep the real session, Dokploy client, route, psql CSV parser and normalization.
const mocks = vi.hoisted(() => ({
  cookie: "",
  fetch: vi.fn(),
  docker: {
    listPgContainers: vi.fn(),
    inspectPgIdentity: vi.fn(),
    runPsqlCsv: vi.fn(),
  },
}));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: mocks.cookie }) }) }));
vi.mock("../docker", () => mocks.docker);

const origin = "http://dashboard.test";
const tables = { op: "tables", serviceId: "db-id" };
const mapping = { id: "order_id", stage: "step", at: "recorded_at" };
const events = { ...tables, op: "events", schema: "public", table: "events", mapping };
const projects = [{
  projectId: "shop", name: "Juniper",
  environments: [{ environmentId: "prod", name: "Production", postgres: [{ postgresId: tables.serviceId }], redis: [{ redisId: "redis-id" }] }],
}];
const detail = { postgresId: tables.serviceId, name: "Shop", appName: "shop-db", serverId: null, databasePassword: "private-value" };
const container = { id: "running-id", name: "shop-db.1.x", key: "shop-db.1.x", image: "postgres:16" };
const catalog = [
  "schema_name,table_name,column_name",
  "public,events,order_id", "public,events,step", "public,events,recorded_at", "public,events,password",
  "public,events,customerPhone", "public,events,sessionId", "public,events,userURL",
].join("\n");
const records = [
  "case_id,stage,event_time",
  "private-value,Ordered,2026-01-01 00:00:00+00",
  "private-value,Shipped,2026-01-02 00:00:00+00",
].join("\n");

function result(stdout: string) {
  return { stdout, stderr: "", exitCode: 0, truncated: false };
}

function post(body: unknown = tables, headers: Record<string, string> = {}) {
  return POST(new Request(`${origin}/api/flowprint`, {
    method: "POST",
    headers: {
      origin, "content-type": "application/json",
      ...(mocks.cookie && { cookie: `${SESSION_COOKIE}=${mocks.cookie}` }),
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
}

function noDocker() {
  for (const stub of Object.values(mocks.docker)) expect(stub).not.toHaveBeenCalled();
}

function token(iat = Date.now()) {
  return sealSession({ email: "owner@example.test", dokployCookie: "auth=owner", iat });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-02-01T00:00:00Z"));
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "flowprint-test-secret");
  mocks.cookie = token();
  vi.stubGlobal("fetch", mocks.fetch);
  mocks.fetch.mockImplementation(async (url: string) => {
    if (url.endsWith("/api/project.all")) return Response.json(projects);
    if (url.endsWith("/api/postgres.one?postgresId=db-id")) return Response.json(detail);
    throw new Error("Unexpected Dokploy request");
  });
  mocks.docker.listPgContainers.mockResolvedValue([container]);
  mocks.docker.inspectPgIdentity.mockResolvedValue({ user: "postgres", db: "shop", password: "private-value" });
  mocks.docker.runPsqlCsv.mockImplementation(async (_, sql: string) =>
    result(sql.includes("pg_class") ? catalog : records));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("Flowprint source picker", () => {
  it("lists only the user's Postgres names and IDs without querying containers or returning credentials", async () => {
    expect(await listLocalPostgres()).toEqual([{ id: tables.serviceId, name: "Juniper / Production / Shop" }]);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    for (const [, init] of mocks.fetch.mock.calls) expect(new Headers(init.headers).get("cookie")).toBe("auth=owner");
    noDocker();
  });

  it("requires a matching database and unambiguous local server", async () => {
    for (const change of [{ serverId: "remote" }, { serverId: undefined }, { server: { ipAddress: "remote" } }, { postgresId: "another" }]) {
      mocks.fetch.mockResolvedValueOnce(Response.json(projects)).mockResolvedValueOnce(Response.json({ ...detail, ...change }));
      expect(await listLocalPostgres()).toEqual([]);
    }
    noDocker();
  });
});

describe("Flowprint request boundary", () => {
  it.each([
    ["{", 400],
    [null, 400],
    [{ op: "query", serviceId: "db-id" }, 400],
    [{ ...tables, serviceId: ["db-id"] }, 400],
    [{ ...tables, target: "another-db" }, 400],
    [{ ...events, sql: "SELECT 1" }, 400],
    [{ ...events, allowWrites: true }, 400],
    [{ ...events, serviceId: "postgres://elsewhere/db" }, 400],
    [{ ...events, schema: 'public"; --' }, 400],
    [{ ...events, schema: "pg_catalog" }, 400],
    [{ ...events, table: "a".repeat(64) }, 400],
    [{ ...events, mapping: null }, 400],
    [{ ...events, mapping: { ...mapping, stage: "password" } }, 400],
    [{ ...events, mapping: { ...mapping, additional: "name" } }, 400],
    [{ ...events, mapping: { ...mapping, stage: "step; SELECT 1" } }, 400],
    [{ ...events, mapping: { ...mapping, id: mapping.stage } }, 400],
    [JSON.stringify(tables) + " ".repeat(4096), 413],
  ] as const)("rejects invalid input before Docker access (%#)", async (body, status) => {
    expect((await post(body)).status).toBe(status);
    noDocker();
  });

  it("requires same-origin evidence and JSON even when the cookie is valid", async () => {
    expect((await post(events, { origin: "http://elsewhere.test" })).status).toBe(403);
    expect((await post(events, { origin: "" })).status).toBe(403);
    expect((await post(events, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await post(events, { "content-type": "text/plain" })).status).toBe(415);
    noDocker();
  });

  it("rejects missing, forged and expired cookies before contacting Dokploy", async () => {
    for (const cookie of ["", "invalid", token(Date.now() - SESSION_MAX_AGE * 1000)]) {
      mocks.cookie = cookie;
      expect((await post(events)).status).toBe(401);
    }
    expect(mocks.fetch).not.toHaveBeenCalled();
    noDocker();
  });

  it("rechecks membership between table discovery and reading events", async () => {
    expect((await post()).status).toBe(200);
    vi.clearAllMocks();
    mocks.fetch.mockResolvedValueOnce(Response.json([]));
    expect((await post(events)).status).toBe(403);
    expect((await post({ ...tables, serviceId: "redis-id" })).status).toBe(403);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    noDocker();
  });

  it("fails closed on revoked sessions, unavailable authorization and invalid trees", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response("", { status: 401 }))
      .mockRejectedValueOnce(new Error("private-value")).mockResolvedValueOnce(Response.json(null));
    for (const status of [401, 503, 503]) {
      const response = await post();
      expect(response.status).toBe(status);
      expect(await response.text()).not.toContain("private-value");
    }
    noDocker();
  });

  it.each([
    [new Response("private-value", { status: 401 }), 401],
    [Response.json({ code: "denied" }, { status: 401 }), 403],
    [new Response("private-value", { status: 403 }), 403],
    [new Response("private-value", { status: 500 }), 503],
  ] as const)("handles authorization failures between membership and service detail lookups (%#)", async (failure, status) => {
    mocks.fetch.mockResolvedValueOnce(Response.json(projects)).mockResolvedValueOnce(failure);
    const response = await post(events);
    expect(response.status).toBe(status);
    expect(await response.text()).not.toContain("private-value");
    noDocker();
  });

  it.each([{ serverId: "remote" }, { serverId: undefined }, { server: { ipAddress: "remote" } },
    { postgresId: "other" }, { appName: "" }])("rejects non-local or mismatched service details (%#)", async (change) => {
    mocks.fetch.mockResolvedValueOnce(Response.json(projects)).mockResolvedValueOnce(Response.json({ ...detail, ...change }));
    expect((await post()).status).toBe(403);
    noDocker();
  });
});

describe("Flowprint Postgres reads", () => {
  it("uses the caller's session and exposes only eligible catalog fields", async () => {
    const response = await post();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({
      tables: [{ schema: "public", table: "events", columns: Object.values(mapping) }],
    });
    for (const [, init] of mocks.fetch.mock.calls) expect(new Headers(init.headers).get("cookie")).toBe("auth=owner");
    expect(mocks.docker.listPgContainers).toHaveBeenCalledWith("shop-db", true);
    expect(mocks.docker.listPgContainers.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.fetch.mock.invocationCallOrder[1]);
    const sql = mocks.docker.runPsqlCsv.mock.calls[0][1];
    expect(sql).toContain("c.relkind = 'r'");
    expect(sql).toContain("NOT c.relrowsecurity");
    expect(sql).toContain("pg_catalog.pg_inherits");
    expect(sql).toContain("a.attgenerated = ''");
    expect(sql).toContain("t.typnamespace = 'pg_catalog'::regnamespace");
  });

  it("rejects an oversized catalog instead of offering a partial table list", async () => {
    const rows = Array.from({ length: 4097 }, (_, i) => `public,orders,step_${i}`);
    mocks.docker.runPsqlCsv.mockResolvedValueOnce(result(["schema_name,table_name,column_name", ...rows].join("\n")));
    expect((await post()).status).toBe(422);
  });

  it("suppresses returned catalog names that contain the database password", async () => {
    mocks.docker.inspectPgIdentity.mockResolvedValueOnce({ user: "postgres", db: "shop", password: "private_value" });
    mocks.docker.runPsqlCsv.mockResolvedValueOnce(result(catalog + "\npublic,events,private_value"));
    expect(await (await post()).json()).toEqual({
      tables: [{ schema: "public", table: "events", columns: Object.values(mapping) }],
    });
  });

  it("revalidates the mapping and returns pseudonymous, bounded event rows", async () => {
    const response = await post(events);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const data = await response.json();
    expect(JSON.stringify(data)).not.toContain("private-value");
    expect(data).toEqual({ events: [
      { id: "#0001", stage: "Ordered", at: Date.UTC(2026, 0, 1) },
      { id: "#0001", stage: "Shipped", at: Date.UTC(2026, 0, 2) },
    ] });
    const calls = mocks.docker.runPsqlCsv.mock.calls;
    expect(calls).toHaveLength(2);
    for (const [target, , options] of calls) {
      expect(target.id).toBe(container.id);
      expect(options).toMatchObject({ readOnly: true, localOnly: true });
    }
    expect(calls[0][1]).toContain("pg_class");
    const query = calls[1][1];
    expect(query).toContain('FROM ONLY "public"."events"');
    for (const column of Object.values(mapping)) expect(query).toContain(`"${column}"`);
    expect(query).toContain(`LIMIT ${MAX_EVENTS + 1}`);
    expect(query).not.toMatch(/SELECT\s+\*|password/i);
  });

  it("refuses stale or forged column names before any table read", async () => {
    expect((await post({ ...events, mapping: { ...mapping, stage: "missing" } })).status).toBe(422);
    expect(mocks.docker.runPsqlCsv).toHaveBeenCalledTimes(1);
  });

  it.each([
    records.replace("Shipped", "alice@example.test"),
    records.replace("Shipped", "private-value"),
    records.replace("2026-01-02", "2026-01-01"),
    records.replace("2026-01-02", "2026-02-30"),
    records.replace("Shipped", "\u0001NULL\u0001"),
  ])("never returns unsafe stage values, invalid times or ambiguous order (%#)", async (rows) => {
    mocks.docker.runPsqlCsv.mockResolvedValueOnce(result(catalog)).mockResolvedValueOnce(result(rows));
    const response = await post(events);
    expect(response.status).toBe(422);
    expect(await response.text()).not.toMatch(/private-value|alice@example|Ordered|Shipped/);
  });

  it("refuses results over the event cap instead of returning partial journeys", async () => {
    const rows = Array.from({ length: MAX_EVENTS + 1 }, (_, i) =>
      `private-value-${Math.floor(i / 2)},Ordered,2026-01-0${i % 2 + 1}`);
    mocks.docker.runPsqlCsv.mockResolvedValueOnce(result(catalog))
      .mockResolvedValueOnce(result(["case_id,stage,event_time", ...rows].join("\n")));
    const response = await post(events);
    expect(response.status).toBe(422);
    expect(await response.text()).not.toMatch(/private-value|Ordered/);
  });

  it("rejects a truncated event stream even when the rows parse cleanly", async () => {
    mocks.docker.runPsqlCsv.mockResolvedValueOnce(result(catalog))
      .mockResolvedValueOnce({ ...result(records), truncated: true });
    const response = await post(events);
    expect(response.status).toBe(422);
    expect(await response.text()).not.toMatch(/private-value|Ordered|Shipped/);
  });

  it("will not guess a container or pass libpq connection strings", async () => {
    mocks.docker.listPgContainers.mockResolvedValueOnce([]).mockResolvedValueOnce([container, container]);
    mocks.docker.inspectPgIdentity.mockResolvedValueOnce({ user: "postgres", db: "host=elsewhere" });
    for (let i = 0; i < 3; i++) expect((await post()).status).toBe(422);
    expect(mocks.docker.runPsqlCsv).not.toHaveBeenCalled();
  });

  it("never serves partial output or exposes Docker or psql errors", async () => {
    mocks.docker.runPsqlCsv.mockResolvedValueOnce({ ...result(catalog), truncated: true })
      .mockResolvedValueOnce({ ...result(catalog), stderr: "private-value", exitCode: 1 })
      .mockRejectedValueOnce(new Error("private-value"));
    for (const status of [422, 422, 503]) {
      const response = await post();
      expect(response.status).toBe(status);
      expect(await response.text()).not.toMatch(/private-value|order_id/);
    }
  });
});
