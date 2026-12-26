import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "../app/api/services/cron/route";
import { sealSession } from "./session";
import { SERVICE_CRON_NAME } from "./service-cron";

vi.mock("server-only", () => ({}));

const origin = "http://dashboard.test";
const applicationId = "app";
const command = "TOKEN=SENTINEL node job.js";
const schedule = {
  scheduleId: "job", name: SERVICE_CRON_NAME, applicationId, command, cronExpression: "0 0 * * *",
  shellType: "sh", timezone: "UTC", enabled: true,
};
const read = { applicationId, operation: "read" };
const save = { applicationId, operation: "save", cronSchedule: "30 1 * * *", previous: null };
const api = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
let rows: unknown[];
let role: string;
let app: Record<string, unknown>;
let cookie: string;

function call(body: unknown, headers: Record<string, string> = {}) {
  return POST(new Request(origin + "/api/services/cron", {
    method: "POST", headers: { cookie, origin, "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  }));
}
function writes() {
  return api.mock.calls.filter(([, init]) => init.method === "POST")
    .map(([url, init]) => [url.split("/api/")[1], JSON.parse(String(init.body))]);
}
beforeEach(() => {
  rows = [{ ...schedule, name: "manual", scheduleId: "manual" }];
  role = "editor";
  app = { applicationId, command };
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "cron-unit-test");
  cookie = "switchyard_session=" + sealSession({ email: "editor@example.test", dokployCookie: "user=editor" });
  vi.stubGlobal("fetch", api);
  api.mockReset().mockImplementation(async (url, init) => {
    if (new Headers(init.headers).get("cookie") !== "user=editor") throw new Error("Unverified user");
    if (url.endsWith("project.all")) return Response.json([{
      projectId: "p", environments: [{ environmentId: "e", applications: [{ applicationId }] }],
    }]);
    if (url.endsWith("user.get")) return Response.json({ role });
    if (url.endsWith("application.one?applicationId=app")) return Response.json(app);
    if (url.endsWith("schedule.list?id=app&scheduleType=application")) return Response.json(rows);
    if (url.endsWith("schedule.create")) rows.push({ scheduleId: "job", ...JSON.parse(String(init.body)) });
    if (init.method === "POST") return Response.json({});
    throw new Error("Unexpected request");
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("service cron route", () => {
  it("limits read results to settings and compares commands without disclosing them", async () => {
    rows.push({ ...schedule, command: "other secret" });
    const response = await call(read);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(await response.json()).toEqual({ cronSchedule: schedule.cronExpression, commandChanged: true, paused: false });
  });

  it("creates a single UTC cron for simultaneous saves and runs the stored command", async () => {
    const result = await Promise.all([call(save), call(save)]);
    expect(result.map(response => response.status).sort()).toEqual([200, 409]);
    for (const response of result) expect(await response.text()).not.toContain("SENTINEL");
    expect(writes()).toEqual([["schedule.create", {
      applicationId, scheduleType: "application", command, name: SERVICE_CRON_NAME, cronExpression: save.cronSchedule,
      timezone: "UTC", enabled: true, shellType: "sh",
    }]]);
  });

  it("updates and removes only the matching job", async () => {
    rows.push(schedule);
    const previous = schedule.cronExpression;
    expect((await call({ ...save, previous })).status).toBe(200);
    app.command = null;
    expect((await call({ ...save, previous, cronSchedule: null })).status).toBe(200);
    expect(writes()).toEqual([
      ["schedule.update", { scheduleId: "job", name: SERVICE_CRON_NAME, command, cronExpression: save.cronSchedule,
        timezone: "UTC", enabled: true, shellType: "sh" }],
      ["schedule.delete", { scheduleId: "job" }],
    ]);
  });

  it("rejects ambiguous sessions and cross-origin attempts before backend calls", async () => {
    expect((await call(save, { cookie: "" })).status).toBe(401);
    expect((await call(save, { cookie: cookie + "; " + cookie })).status).toBe(401);
    expect((await call(save, { origin: "https://other.test" })).status).toBe(403);
    expect(api).not.toHaveBeenCalled();
  });

  it("checks role, service ownership and schedule bindings before writing", async () => {
    role = "viewer";
    expect((await call(save)).status).toBe(403);
    role = "editor";
    expect((await call({ ...save, applicationId: "other" })).status).toBe(403);
    app.environmentId = "other";
    expect((await call(save)).status).toBe(403);
    expect(api.mock.calls.some(([url]) => url.includes("schedule."))).toBe(false);
    delete app.environmentId;
    rows.push({ ...schedule, applicationId: "other" });
    expect((await call(save)).status).toBe(403);
    expect(writes()).toEqual([]);
  });

  it("rejects forged commands, invalid schedules and missing start commands", async () => {
    expect((await call({ ...save, command: "injected" })).status).toBe(400);
    expect((await call({ ...save, scheduleId: "manual" })).status).toBe(400);
    expect((await call({ ...save, cronSchedule: "99 * * * *" })).status).toBe(400);
    app.command = "";
    expect((await call(save)).status).toBe(400);
    expect(writes()).toEqual([]);
  });

  it("leaves paused and ambiguous schedules untouched", async () => {
    rows.push({ ...schedule, enabled: false });
    expect((await call(save)).status).toBe(409);
    rows = [schedule, { ...schedule, name: "manual" }];
    expect((await call({ ...save, previous: schedule.cronExpression, cronSchedule: null })).status).toBe(409);
    expect(writes()).toEqual([]);
  });

  it("preserves upstream session failures and never echoes Dokploy command excerpts", async () => {
    for (const status of [401, 403, 500]) {
      api.mockResolvedValueOnce(new Response(command, { status }));
      const response = await call(save);
      expect(response.status).toBe(status === 500 ? 503 : status);
      expect(await response.text()).not.toContain("SENTINEL");
    }
  });
});
