import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/ops-center/route";
import { sealSession } from "@/lib/session";
import { DEFAULT_BUDGETS } from "./model";

const mocks = vi.hoisted(() => ({
  workspace: vi.fn(), fetch: vi.fn(), restart: vi.fn(), probes: vi.fn(), ownership: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/docker", () => ({}));
vi.mock("@/lib/site-publisher/history", () => ({ getProbeHistory: mocks.probes }));
vi.mock("@/lib/dokploy", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/dokploy")>(),
  loadWorkspace: mocks.workspace,
  databaseAction: mocks.restart,
  requireServiceOwnership: mocks.ownership,
}));

const origin = "https://dashboard.test";
const preview = { action: "playbook", playbook: "restart", serviceId: "other-service", dryRun: true };
let role: string;

function request(body?: unknown, user = "alice") {
  const token = sealSession({ email: user + "@example.test", dokployCookie: "session=" + user });
  return new Request(origin + "/api/ops-center", {
    method: body === undefined ? "GET" : "POST",
    headers: { origin, "content-type": "application/json", cookie: "switchyard_session=" + token },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("SWITCHYARD_STORE_URL", "");
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "ops-test-secret");
  vi.stubGlobal("fetch", mocks.fetch);
  role = "owner";
  mocks.workspace.mockResolvedValue({ projects: [], services: [] });
  mocks.probes.mockResolvedValue([]);
  mocks.fetch.mockImplementation(async (url: string, init: RequestInit) => {
    const cookie = new Headers(init.headers).get("cookie");
    if (cookie !== "session=alice" && cookie !== "session=bob") return new Response(null, { status: 401 });
    if (url.endsWith("/api/project.all")) return Response.json([]);
    if (url.endsWith("/api/user.get")) {
      return Response.json({ role, userId: cookie.slice(8), organizationId: "org" });
    }
    throw new Error("Unexpected backend request.");
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("operations center API", () => {
  it.each([GET, POST])("rejects forged sessions on %s without reading telemetry", async (handler) => {
    const req = request(handler === POST ? preview : undefined);
    req.headers.set("cookie", "switchyard_session=forged");
    expect((await handler(req)).status).toBe(401);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.workspace).not.toHaveBeenCalled();
  });

  it("rechecks the current role on every sensitive read, preview and mutation", async () => {
    expect((await GET(request())).status).toBe(200);
    mocks.workspace.mockClear();
    role = "member";
    const write = request({ ...preview, dryRun: false, confirmed: true });
    write.headers.set("x-role", "owner");
    expect((await GET(request())).status).toBe(403);
    expect((await POST(request(preview))).status).toBe(403);
    expect((await POST(write)).status).toBe(403);
    expect(write.bodyUsed).toBe(false);
    expect(mocks.workspace).not.toHaveBeenCalled();
  });

  it.each([null, "https://evil.test", "null"])("rejects unsafe POST origin %s before parsing", async (value) => {
    const req = request(preview);
    if (value === null) req.headers.delete("origin");
    else req.headers.set("origin", value);
    expect((await POST(req)).status).toBe(403);
    expect(req.bodyUsed).toBe(false);
    expect(mocks.workspace).not.toHaveBeenCalled();
  });

  it("persists goal changes only for the verified actor and never caches the report", async () => {
    role = "admin";
    const budgets = { uptimePct: 99.5, latencyMs: 1200, errorPct: 2 };
    const saved = await POST(request({ action: "budgets", budgets }));
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({});
    const report = await GET(request());
    expect(report.headers.get("cache-control")).toContain("no-store");
    expect(await report.json()).toMatchObject({ budgets, cards: [], alerts: [], audit: [] });
    const other = await GET(request(undefined, "bob"));
    expect(await other.json()).toMatchObject({ budgets: DEFAULT_BUDGETS });
  });

  it.each([
    ["malformed JSON", '{"invalid-json":"do-not-echo"'],
    ["prototype keys", '{"action":"playbook","__proto__":{"confirmed":true},"playbook":"restart","serviceId":"billing","dryRun":false}'],
    ["invalid budgets", { action: "budgets", budgets: { ...DEFAULT_BUDGETS, uptimePct: -1 } }],
    ["unconfirmed changes", { ...preview, dryRun: false }],
    ["unknown playbooks", { ...preview, playbook: "do-not-echo" }],
  ])("rejects %s without echoing inputs", async (_, input) => {
    const response = await POST(request(input));
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain("do-not-echo");
  });

  it("acknowledges only current alerts and keeps private service details out of exports", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    mocks.workspace.mockResolvedValue({
      projects: [],
      services: [{ id: "site", name: "Shop", kind: "application", status: "done", env: "PASSWORD=do-not-echo" }],
    });
    mocks.probes.mockResolvedValue([
      { serviceId: "site", ok: false, latencyMs: 100, at: Date.now() },
      { serviceId: "unmanaged", ok: false, latencyMs: 100, at: Date.now() },
    ]);
    const report = await (await GET(request())).json();
    expect(JSON.stringify(report)).not.toContain("do-not-echo");
    expect(report.alerts).toEqual([expect.objectContaining({ serviceId: "site", acknowledged: false })]);
    const acknowledge = { action: "acknowledge", alertId: report.alerts[0].id };
    expect((await POST(request(acknowledge))).status).toBe(200);
    expect((await (await GET(request())).json()).alerts[0].acknowledged).toBe(true);
    mocks.probes.mockResolvedValue([]);
    expect((await POST(request(acknowledge))).status).toBe(400);
  });

  it.each([true, false])("denies out-of-scope playbooks with dryRun=%s", async (dryRun) => {
    const response = await POST(request(dryRun ? preview : { ...preview, dryRun, confirmed: true }));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Access denied.", code: "forbidden" });
    expect(mocks.restart).not.toHaveBeenCalled();
  });

  it("previews a managed restart without returning credentials or touching the database", async () => {
    mocks.workspace.mockResolvedValue({
      projects: [],
      services: [{
        id: "billing", name: "Billing", kind: "database", engine: "postgres", status: "running",
        databasePassword: "do-not-echo",
      }],
    });
    const response = await POST(request({ ...preview, serviceId: "billing" }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ result: { playbook: "restart", serviceId: "billing", dryRun: true } });
    expect(JSON.stringify(body)).not.toContain("do-not-echo");
    expect(mocks.restart).not.toHaveBeenCalled();
  });

  it("checks ownership again at execution, then records the confirmed result", async () => {
    const scope = { projectId: "retail", environmentId: "live" };
    mocks.workspace.mockResolvedValue({
      projects: [],
      services: [{ ...scope, id: "db", name: "Database", kind: "database", engine: "postgres", status: "running" }],
    });
    const action = { ...preview, serviceId: "db", dryRun: false, confirmed: true };
    mocks.ownership.mockRejectedValueOnce({ status: 403, message: "do-not-echo" });
    const denied = await POST(request(action));
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain("do-not-echo");
    expect(mocks.restart).not.toHaveBeenCalled();
    expect((await POST(request(action))).status).toBe(200);
    expect(mocks.ownership.mock.calls).toEqual([["postgres", "db", scope], ["postgres", "db", scope]]);
    expect(mocks.restart.mock.calls).toEqual([["postgres", "db", "stop"], ["postgres", "db", "start"]]);
    const report = await (await GET(request())).json();
    expect(report.audit).toMatchObject([{ outcome: "completed" }, { outcome: "failed" }]);
  });

  it("keeps backend exception details out of the response", async () => {
    mocks.workspace.mockRejectedValue(new Error("DATABASE_PASSWORD=do-not-echo"));
    const response = await GET(request());
    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(await response.text()).not.toContain("do-not-echo");
  });
});
