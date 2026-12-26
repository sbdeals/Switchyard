import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { proxy } from "@/proxy";
import * as agents from "@/app/api/call-agent/agents/route";
import * as agent from "@/app/api/call-agent/agents/[id]/route";
import * as calls from "@/app/api/call-agent/calls/route";
import * as call from "@/app/api/call-agent/calls/[id]/route";
import { POST as simulate } from "@/app/api/call-agent/simulate/route";
import { POST as probe } from "@/app/api/call-agent/probe/route";
import { sealSession, SESSION_COOKIE, SESSION_MAX_AGE } from "../session";
import { createPreset } from "./presets";

vi.mock("server-only", () => ({}));

// Keep session decryption, authorization, flow execution and encrypted storage
// real. Only the requests leaving the dashboard process are intercepted.
const origin = "https://dashboard.test";
const memberships = new Map([
  ["owner", { role: "owner", organizationId: "a" }],
  ["admin", { role: "admin", organizationId: "a" }],
  ["reader", { role: "member", organizationId: "a" }],
  ["neighbor", { role: "owner", organizationId: "b" }],
]);
const fetchMock = vi.fn<typeof fetch>();
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(process.cwd(), ".call-api-"));
  vi.stubEnv("SWITCHYARD_CALL_DATA_DIR", dir);
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-only-call-session-secret");
  vi.stubEnv("SWITCHYARD_CALL_ENCRYPTION_SECRET", "test-only-call-encryption-secret");
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset().mockImplementation(async (url, init) => {
    if (!String(url).endsWith("/api/user.get")) throw new Error("Unexpected network request");
    const cookie = new Headers(init?.headers).get("cookie");
    const member = cookie?.startsWith("dokploy=") && memberships.get(cookie.slice(8));
    return member ? Response.json({ ...member, signInBlock: null }) : new Response(null, { status: 401 });
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

function cookie(user: string, iat = Date.now()) {
  // The displayed email is deliberately identical for every organization.
  const token = sealSession({ dokployCookie: `dokploy=${user}`, email: "owner@example.test", iat });
  return `${SESSION_COOKIE}=${token}`;
}

function request(path: string, method = "GET", body?: unknown, user = "owner") {
  return new Request(`${origin}/api/call-agent/${path}`, {
    method,
    headers: {
      origin, cookie: cookie(user), "content-type": "application/json",
      "x-switchyard-call-org": memberships.get(user)!.organizationId,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const item = (id: string) => ({ params: Promise.resolve({ id }) });
const draft = createPreset("plumber");
const run = {
  agent: draft, afterHours: false,
  utterances: ["There’s a burst pipe. Call 202-555-0109 or email me@example.test."],
};
const id = "203b61ae-b27a-4fb1-a088-ae8422d04e50";
const writes = [
  { path: "agents", method: "POST", handler: agents.POST, body: draft },
  { path: `agents/${id}`, method: "PUT", handler: agent.PUT, body: draft },
  { path: `agents/${id}`, method: "DELETE", handler: agent.DELETE },
  { path: "calls", method: "POST", handler: calls.POST, body: run },
  { path: `calls/${id}`, method: "PATCH", handler: call.PATCH, body: { disposition: "Dispatched" } },
  { path: `calls/${id}`, method: "DELETE", handler: call.DELETE },
  { path: "probe", method: "POST", handler: probe },
];
const posts = [...writes, { path: "simulate", method: "POST", handler: simulate, body: run }];
const routes = [
  ...posts,
  { path: "agents", method: "GET", handler: agents.GET },
  { path: `agents/${id}`, method: "GET", handler: agent.GET },
  { path: "calls", method: "GET", handler: calls.GET },
  { path: `calls/${id}`, method: "GET", handler: call.GET },
];

describe("call studio access checks at the route boundary", () => {
  it("denies framing the interactive studio without changing its session gate", () => {
    const url = origin + "/calls";
    expect(proxy(new NextRequest(url)).headers.get("location")).toContain("/login");
    const response = proxy(new NextRequest(url, { headers: { cookie: cookie("owner") } }));
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
  });

  it.each(["/", "/login"])("denies framing %s before client-side navigation to the Studio", (path) => {
    const response = proxy(new NextRequest(origin + path, { headers: { cookie: cookie("owner") } }));
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
  });

  it("rejects stale pages on every route when a user switches organizations in another tab", async () => {
    for (const { path, method, handler, body } of routes) {
      for (const stale of [null, "a", "a, b"]) {
        const req = request(path, method, body, "neighbor");
        if (stale) req.headers.set("x-switchyard-call-org", stale);
        else req.headers.delete("x-switchyard-call-org");
        const res = await handler(req, item(id));
        expect(res.status, method + " " + path).toBe(403);
        expect(await res.json()).toMatchObject({ code: "forbidden" });
      }
    }
    expect(await readdir(dir)).toEqual([]);
  });

  it("blocks cross-site board reads while allowing the browser to omit Origin on a same-origin GET", async () => {
    for (const site of ["same-site", "cross-site", "unrecognized"]) {
      const req = request("calls");
      req.headers.delete("origin");
      req.headers.set("sec-fetch-site", site);
      expect((await calls.GET(req)).status).toBe(403);
    }
    const req = request("calls");
    req.headers.set("origin", "https://other.test");
    expect((await calls.GET(req)).status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
    req.headers.delete("origin");
    req.headers.set("sec-fetch-site", "same-origin");
    const response = await calls.GET(req);
    expect(response.status).toBe(200);
    expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("rejects missing, forged and expired cookies on every route before network or storage", async () => {
    for (const { path, method, handler } of routes) {
      for (const token of [null, `${SESSION_COOKIE}=invalid`, cookie("owner", Date.now() - SESSION_MAX_AGE * 1000)]) {
        const req = request(path, method);
        if (token) req.headers.set("cookie", token);
        else req.headers.delete("cookie");
        const res = await handler(req, item(id));
        expect(res.status, `${method} ${path}`).toBe(401);
        expect(res.headers.get("cache-control")).toBe("no-store");
      }
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await readdir(dir)).toEqual([]);
  });

  it("requires same-origin evidence even when a mutation is invoked directly with a real cookie", async () => {
    for (const { path, method, handler, body } of posts) {
      for (const source of [null, "https://other.test", "cross-site"]) {
        const req = request(path, method, body);
        if (!source) req.headers.delete("origin");
        else if (source === "cross-site") req.headers.set("sec-fetch-site", source);
        else req.headers.set("origin", source);
        expect((await handler(req, item(id))).status, `${method} ${path}`).toBe(403);
      }
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await readdir(dir)).toEqual([]);
  });

  it("denies writes and local probes by read-only members, regardless of client role claims", async () => {
    for (const { path, method, handler, body } of writes) {
      const req = request(path, method, { ...body, role: "owner", canEdit: true }, "reader");
      req.headers.set("x-role", "admin");
      expect((await handler(req, item(id))).status, `${method} ${path}`).toBe(403);
    }
    expect(fetchMock).toHaveBeenCalledTimes(writes.length);
    expect(await readdir(dir)).toEqual([]);
  });

  it("rechecks current membership on every poll and hides upstream error bodies", async () => {
    const poll = () => calls.GET(request("calls"));
    expect((await poll()).status).toBe(200);
    for (const member of [
      null, { role: "owner" }, { organizationId: "../a", role: "admin" },
      { organizationId: "a", role: "guest" }, { organizationId: "a", role: "owner", signInBlock: "blocked" },
    ]) {
      fetchMock.mockResolvedValueOnce(Response.json(member));
      expect((await poll()).status).toBe(403);
    }
    for (const status of [401, 403, 503]) {
      fetchMock.mockResolvedValueOnce(new Response("internal secret", { status }));
      const res = await poll();
      expect(res.status).toBe(status);
      expect(await res.text()).not.toContain("internal secret");
    }
  });
});

describe("organization-scoped studio workflow", () => {
  it("lets an admin manage an agent, and never lets a different organization use its ID", async () => {
    const response = await agents.POST(request("agents", "POST", {
      ...draft, id, organizationId: "b", apiKey: "never-save", webhookUrl: "https://external.test",
    }, "admin"));
    expect(response.status).toBe(201);
    const { agent: saved } = await response.json();
    expect(saved).toEqual({ ...draft, id: expect.any(String) });
    expect(saved.id).not.toBe(id);
    const path = "agents/" + saved.id;
    const target = item(saved.id);
    expect(await (await agents.GET(request("agents", "GET", undefined, "reader"))).json())
      .toEqual({ canEdit: false, agents: [saved] });
    expect(await (await agents.GET(request("agents", "GET", undefined, "neighbor"))).json())
      .toEqual({ canEdit: true, agents: [] });

    const edit = { ...saved, name: "Dispatch" };
    const other = (method: string, body?: unknown) => request(path, method, body, "neighbor");
    expect((await agent.GET(other("GET"), target)).status).toBe(404);
    expect((await agent.PUT(other("PUT", edit), target)).status).toBe(404);
    expect((await agent.DELETE(other("DELETE"), target)).status).toBe(404);
    expect((await calls.POST(request("calls", "POST", { ...run, agent: saved }, "neighbor"))).status).toBe(404);
    expect((await agent.PUT(request(path, "PUT", { ...edit, id }), target)).status).toBe(400);
    expect(await (await agent.PUT(request(path, "PUT", edit), target)).json()).toEqual({ agent: edit });
    expect(await (await agent.GET(request(path), target)).json()).toEqual({ agent: edit });
    expect((await agent.DELETE(request(path, "DELETE"), target)).status).toBe(200);
    expect((await agent.GET(request(path), target)).status).toBe(404);
  });

  it("masks previews, recomputes saved calls, and scopes transcripts and dispositions to the active organization", async () => {
    const preview = await simulate(request("simulate", "POST", run, "reader"));
    expect(preview.status).toBe(200);
    const safe = await preview.json();
    expect(JSON.stringify(safe)).not.toMatch(/555-0109|me@example/);
    expect(await readdir(dir)).toEqual([]);

    const created = await calls.POST(request("calls", "POST", {
      ...run, source: "sip", disposition: "Resolved", organizationId: "b",
      transcript: [{ text: "fake" }], fields: { secret: "fake" }, escalation: null,
    }));
    expect(created.status).toBe(201);
    const { call: saved } = await created.json();
    expect(saved).toEqual({
      ...safe, source: "simulator", disposition: "New", agentId: "", agentName: draft.name,
      fieldLabels: expect.objectContaining({ jobType: "Job type", urgency: "Urgency" }),
      id: expect.any(String), createdAt: expect.any(String),
    });
    expect(saved.escalation).toBe("emergency");
    const board = await (await calls.GET(request("calls", "GET", undefined, "reader"))).json();
    expect(board.calls).toHaveLength(1);
    expect(board.calls[0]).not.toHaveProperty("transcript");
    const path = "calls/" + saved.id;
    const target = item(saved.id);
    const change = { disposition: "Dispatched" };
    const other = (method: string, body?: unknown) => request(path, method, body, "neighbor");
    expect((await (await calls.GET(other("GET"))).json()).calls).toEqual([]);
    expect((await call.GET(other("GET"), target)).status).toBe(404);
    expect((await call.PATCH(other("PATCH", change), target)).status).toBe(404);
    expect((await call.DELETE(other("DELETE"), target)).status).toBe(404);
    expect((await call.PATCH(request(path, "PATCH", { disposition: "unknown" }), target)).status).toBe(400);
    expect((await call.PATCH(request(path, "PATCH", change, "admin"), target)).status).toBe(200);
    const detail = await call.GET(request(path, "GET", undefined, "reader"), target);
    expect(await detail.json()).toEqual({ call: { ...saved, ...change } });
    expect((await call.DELETE(request(path, "DELETE"), target)).status).toBe(200);
    expect((await call.GET(request(path), target)).status).toBe(404);
  });

  it("preserves custom field labels from the validated draft on historical tickets", async () => {
    const fields = [{ key: "field1", label: "Boiler model", required: true }];
    const response = await calls.POST(request("calls", "POST", {
      ...run, agent: { ...draft, fields }, utterances: ["Boiler model: Horizon"],
      fieldLabels: { field1: "Untrusted", extra: "Hidden" },
    }));
    expect(response.status).toBe(201);
    const { calls: [summary] } = await (await calls.GET(request("calls"))).json();
    expect(summary.fields).toEqual({ field1: "Horizon" });
    expect(summary.fieldLabels).toEqual({ field1: "Boiler model" });
  });

  it("rejects ambiguous, oversized or malformed bodies without writing data or echoing it", async () => {
    const wrong = request("agents", "POST", draft);
    wrong.headers.set("content-type", "text/plain");
    expect((await agents.POST(wrong)).status).toBe(415);
    const oversized = request("agents", "POST", "é".repeat(90_000));
    oversized.headers.set("content-length", "1");
    expect((await agents.POST(oversized)).status).toBe(413);
    for (const body of ['{"private@example.test"', { ...draft, name: ["private@example.test"] }]) {
      const failed = await agents.POST(request("agents", "POST", body));
      expect(failed.status).toBe(400);
      expect(await failed.text()).not.toContain("private@example.test");
    }
    expect((await calls.POST(request("calls", "POST", { ...run, utterances: [] }))).status).toBe(400);
    expect(await readdir(dir)).toEqual([]);
  });
});
