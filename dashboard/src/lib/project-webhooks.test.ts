import { createHmac, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DELETE, GET, PATCH, POST } from "@/app/api/projects/[projectId]/webhooks/route";
import { ProjectWebhooks } from "@/components/ProjectWebhooks";
import { domainStatusNetwork } from "./domain-status-network";
import { emitProjectWebhook, listDeployWebhookProjects } from "./project-webhooks";
import { sealSession } from "./session";

vi.mock("server-only", () => ({}));
const https = vi.hoisted(() => vi.fn());
vi.mock("node:https", async (original) => ({ ...await original<typeof import("node:https")>(), request: https }));
vi.mock("./docker", () => ({}));

const origin = "https://dashboard.test";
const settings = {
  url: "https://receiver.example/hooks/url-canary?key=query-canary",
  headers: { Authorization: "Bearer header-canary", "X-Channel": "ops" },
  events: ["deploy.succeeded", "rollback"],
  secret: "signing-canary".repeat(3),
};
const network = vi.fn<typeof fetch>();
const sent = vi.fn();
let projectId: string;
let token: string;
let role: string;
let org: string;
let status: number;

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_STORE_URL", "");
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-key-canary");
  projectId = randomUUID();
  role = "owner";
  org = "team";
  status = 204;
  token = sealSession({ email: "user@example.test", dokployCookie: "dokploy=canary" });
  vi.stubGlobal("fetch", network.mockReset().mockImplementation(async (url, init) => {
    if (new Headers(init?.headers).get("cookie") !== "dokploy=canary") throw new Error("Wrong credentials");
    if (String(url).endsWith("/api/project.all")) {
      return Response.json([{ projectId, organizationId: "team", environments: [] }]);
    }
    if (String(url).endsWith("/api/user.get")) return Response.json({ role, activeOrganizationId: org });
    throw new Error("Unexpected request");
  }));
  vi.spyOn(domainStatusNetwork, "resolve").mockResolvedValue(["8.8.8.8"]);
  sent.mockClear();
  https.mockReset().mockImplementation((_options, callback) => Object.assign(new EventEmitter(), {
    destroy: vi.fn(),
    end(body: string) {
      sent(body);
      callback({ statusCode: status, headers: { location: "https://localhost/canary" }, destroy: vi.fn() });
    },
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function call(method: "GET" | "POST" | "PATCH" | "DELETE", data?: unknown, id?: string,
  headers?: Record<string, string>, project = projectId) {
  const request = new Request(origin + "/api/projects/" + project + "/webhooks" + (id ? "?id=" + id : ""), {
    method, body: data === undefined ? undefined : JSON.stringify(data),
    headers: { "Content-Type": "application/json", origin, cookie: "switchyard_session=" + token, ...headers },
  });
  return { GET, POST, PATCH, DELETE }[method](request, { params: Promise.resolve({ projectId: project }) });
}

async function read(response: Response, code = 200) {
  const body = await response.text();
  expect(response.status, body).toBe(code);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(body).not.toMatch(/canary|dokploy=|location/i);
  return JSON.parse(body);
}

async function create() {
  const { webhooks } = await read(await call("POST", settings), 201);
  return webhooks[0].id as string;
}

describe("project webhook API", () => {
  it("keeps settings collapsed and defers fetching until the section opens", () => {
    const html = renderToStaticMarkup(createElement(ProjectWebhooks, { projectId }));
    expect(html).toContain("<details>");
    expect(html).toContain("Outbound webhooks");
    expect(html).not.toContain("<input");
    expect(network).not.toHaveBeenCalled();
  });

  it("enforces origin, session, project and active membership before data or delivery", async () => {
    const id = await create();
    network.mockClear();
    await read(await call("PATCH", { enabled: false }, id, { origin: "https://other.test", "sec-fetch-site": "same-origin" }), 403);
    await read(await call("POST", settings, undefined, { cookie: "" }), 401);
    await read(await call("DELETE", undefined, id, { cookie: "switchyard_session=x; switchyard_session=" + token }), 401);
    expect(network).not.toHaveBeenCalled();
    await read(await call("GET", undefined, undefined, undefined, "other-project"), 403);
    org = "different-organization";
    await read(await call("POST", { action: "test" }, id), 403);
    org = "team";
    role = "member";
    await read(await call("GET"), 403);
    await read(await call("POST", { action: "test" }, id), 403);
    role = "admin";
    network.mockResolvedValueOnce(new Response("canary", { status: 401 }));
    await read(await call("PATCH", { enabled: false }, id), 401);
    expect(https).not.toHaveBeenCalled();
    expect((await read(await call("GET"))).webhooks[0].enabled).toBe(true);
  });

  it("edits and removes only a scoped, saved webhook without returning write-only fields", async () => {
    const id = await create();
    expect((await read(await call("GET"))).webhooks).toEqual([{
      id, events: settings.events, enabled: true, origin: "https://receiver.example", headerNames: ["Authorization", "X-Channel"],
    }]);
    await read(await call("PATCH", { url: "https://different.example" }, id), 400);
    await read(await call("PATCH", { enabled: false }, id + "&id=" + id), 400);
    await read(await call("DELETE", undefined, "unknown"), 404);
    await read(await call("PATCH", { enabled: false }, id));
    await emitProjectWebhook(projectId, "rollback", {}, org);
    expect(https).not.toHaveBeenCalled();
    await read(await call("PATCH", { ...settings, headers: {}, url: "https://different.example", enabled: true }, id));
    await read(await call("POST", { action: "test" }, id));
    expect(https.mock.calls[0][0].headers.Host).toBe("different.example");
    expect(https.mock.calls[0][0].headers).not.toHaveProperty("Authorization");
    expect((await read(await call("DELETE", undefined, id))).webhooks).toEqual([]);
    await read(await call("POST", { action: "test" }, id), 404);
  });

  it.each([
    { events: [] }, { events: ["test"] }, { events: ["toString"] }, { events: ["rollback", "rollback"] },
    { enabled: "true" }, { projectId: "other" }, { secret: "short" }, { headers: { Host: "localhost" } },
    { headers: { "X-Forwarded-Host": "private" } }, { headers: { "X_SWITCHYARD_SIGNATURE": "forged" } },
    { headers: { "x-token": "a", "X-Token": "b" } }, { headers: { "X-Title": "x\r\nOther: y" } },
    { url: "https://127.1" }, { url: "https://169.254.169.254/latest/meta-data" },
    { url: "https://[::ffff:a9fe:a9fe]" }, { url: "https://metadata.google.internal" },
    { url: "http://example.com" }, { url: "https://user:pass@example.com" },
  ])("rejects invalid or unsafe configuration %j", async change => {
    await read(await call("POST", { ...settings, ...change }), 400);
    expect(domainStatusNetwork.resolve).not.toHaveBeenCalled();
    expect(https).not.toHaveBeenCalled();
  });
});

describe("outbound event delivery", () => {
  it("keeps pending deliveries for retained events while skipping backfill on a new subscription", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const id = await create();
    const occurredAt = Date.now() + 100;
    vi.setSystemTime(occurredAt + 200);
    await read(await call("PATCH", { events: ["deploy.succeeded", "deploy.failed"] }, id));
    await emitProjectWebhook(projectId, "deploy.failed", { occurredAt }, org);
    await emitProjectWebhook(projectId, "deploy.succeeded", { occurredAt }, org);
    expect(sent).toHaveBeenCalledOnce();
    expect(JSON.parse(sent.mock.calls[0][0]).event).toBe("deploy.succeeded");
  });

  it("signs the exact test bytes, pins the address, refuses redirects and checks DNS on every delivery", async () => {
    const id = await create();
    status = 307;
    expect(await read(await call("POST", { action: "test" }, id))).toMatchObject({ ok: false, status: 307 });
    expect(https).toHaveBeenCalledOnce();
    const request = https.mock.calls[0][0];
    expect(request).toMatchObject({
      hostname: "8.8.8.8", servername: "receiver.example", path: "/hooks/url-canary?key=query-canary",
      method: "POST", agent: false, rejectUnauthorized: true, headers: { ...settings.headers, "x-switchyard-event": "test" },
    });
    const raw = sent.mock.calls[0][0];
    const timestamp = request.headers["x-switchyard-timestamp"];
    expect(timestamp).toMatch(/^\d{10}$/);
    const signature = createHmac("sha256", settings.secret).update(timestamp + "." + raw).digest("hex");
    expect(request.headers["x-switchyard-signature"]).toBe("sha256=" + signature);
    expect(JSON.parse(raw)).toMatchObject({ projectId, event: "test", data: {} });
    expect(raw).not.toContain("canary");
    expect(request.headers).not.toHaveProperty("Cookie");
    vi.mocked(domainStatusNetwork.resolve).mockResolvedValue(["8.8.8.8", "169.254.169.254"]);
    await read(await call("POST", { action: "test" }, id), 400);
    await emitProjectWebhook(projectId, "rollback", {}, org);
    expect(https).toHaveBeenCalledOnce();
  });

  it("limits fanout to matching new events for the same organization and project", async () => {
    const id = await create();
    const entry = (await listDeployWebhookProjects()).find(item => item.projectId === projectId)!;
    expect(entry).toMatchObject({ projectId, organizationId: org, since: expect.any(Number) });
    await emitProjectWebhook(projectId, "deploy.succeeded", { occurredAt: entry.since - 1 }, org);
    await emitProjectWebhook(projectId, "deploy.failed", {}, org);
    await emitProjectWebhook(projectId, "rollback", {}, "different");
    await emitProjectWebhook("other", "rollback", {}, org);
    expect(sent).not.toHaveBeenCalled();
    const data = { serviceId: "api", deploymentId: "build", unexpected: "canary" };
    await emitProjectWebhook(projectId, "deploy.succeeded", data, org);
    expect(sent).toHaveBeenCalledOnce();
    expect(JSON.parse(sent.mock.calls[0][0]).data).toEqual({ serviceId: "api", deploymentId: "build" });
    await read(await call("PATCH", { events: ["health.alert", "preview.created"] }, id));
    expect((await listDeployWebhookProjects()).some(item => item.projectId === projectId)).toBe(false);
    await emitProjectWebhook(projectId, "health.alert", { status: 503 }, org);
    await emitProjectWebhook(projectId, "preview.created", { environmentId: "preview" }, org);
    expect(sent).toHaveBeenCalledTimes(3);
  });
});
