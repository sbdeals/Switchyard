import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { proxy } from "@/proxy";
import { loginAction, logoutAction } from "@/app/login/actions";
import { GET as health } from "@/app/api/health/route";
import { GET as expire } from "@/app/api/session/expired/route";
import { GET as approvals } from "@/app/api/agent/approvals/route";
import { PUT as upload } from "@/app/api/agent/mcp/upload/[token]/route";
import { verifySessionForRequest, withSystemSession, request as caller } from "@/lib/dokploy";
import { NEEDS_OWNER, setSystemKeyStore, storedSystemKey } from "@/lib/dokploy-system-key";
import { openSession, sealSession, SESSION_COOKIE } from "@/lib/session";
import { closeDb } from "./core/db";
import { ownerOrRefusal } from "./core/owner";
import { putSecret } from "./core/vault";
import { endSessionsOf, sessionFromRequest } from "./session";

const jar = vi.hoisted(() => new Map<string, string>());
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (key: string) => jar.has(key) ? { value: jar.get(key) } : undefined,
    set: (key: string, value: string) => value ? jar.set(key, value) : jar.delete(key),
  }),
  headers: async () => new Headers(),
}));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => { throw new Error("redirect " + path); },
  unstable_rethrow: () => undefined,
}));

const email = "owner@example.test";
const raw = "dokploy=browser";
const serviceKey = "only-for-background-work";
const fetchMock = vi.fn<typeof fetch>();
const base = "https://dashboard.test";
const deep = () => health(new Request(base + "/api/health?deep=1"));
const browser = (token = jar.get(SESSION_COOKIE)) => new Request(base + "/api/agent/approvals", {
  headers: token ? { cookie: SESSION_COOKIE + "=" + token } : {},
});
const tree = [{ organizationId: "org", environments: [] }];
const member = (role: string) => ({ user: { email }, role, organizationId: "org" });

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "session-for-tests-only");
  vi.stubEnv("SWITCHYARD_DB", ":memory:");
  vi.stubGlobal("fetch", fetchMock);
  jar.clear();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url, init) => {
    const endpoint = new URL(String(url)).pathname;
    expect(init?.redirect).toBe("error");
    if (endpoint === "/api/auth/sign-in/email") return Response.json({}, { headers: { "set-cookie": raw + "; Path=/" } });
    expect(new Headers(init?.headers).get("cookie")).toBe(raw);
    expect(new Headers(init?.headers).has("x-api-key")).toBe(false);
    if (endpoint === "/api/user.get") return Response.json(member("owner"));
    if (endpoint === "/api/project.all") return Response.json(tree);
    if (endpoint === "/api/auth/sign-out") return Response.json({});
    throw new Error("Unexpected backend request");
  });
});
afterEach(() => {
  setSystemKeyStore(undefined);
  closeDb();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function login() {
  const form = new FormData();
  form.set("email", email);
  form.set("password", "synthetic");
  form.set("next", "/agent?c=one");
  await expect(loginAction({}, form)).rejects.toThrow("redirect /agent?c=one");
}

describe("one dashboard login", () => {
  it("leaves a fresh install untouched until Agent is used", async () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-login-"));
    const file = join(dir, "agent.sqlite");
    vi.stubEnv("SWITCHYARD_DB", file);
    try {
      await login();
      expect(openSession(jar.get(SESSION_COOKIE))?.dokployCookie).toBe(raw);
      expect(storedSystemKey()).toBeNull();
      await expect(logoutAction()).rejects.toThrow("redirect /login");
      expect(existsSync(file)).toBe(false);
    } finally {
      closeDb();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["logout", "expiry"])("uses the same session and forgets recovery grants on %s", async (end) => {
    await login();
    const request = browser();
    expect(sessionFromRequest(request)).toEqual(openSession(jar.get(SESSION_COOKIE)));
    expect((await approvals(request)).status).toBe(200);
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    expect(await ownerOrRefusal(request, { lastKnown: true })).toMatchObject({ email, lastKnown: true });
    if (end === "logout") await expect(logoutAction()).rejects.toThrow("redirect /login");
    else expect(expire(request).status).toBe(307);
    fetchMock.mockRejectedValue(new Error("offline"));
    expect(await ownerOrRefusal(request, { lastKnown: true })).toMatchObject({ status: 503 });
  });

  it("denies a role change or different active organization even after a valid owner session", async () => {
    await login();
    const request = browser();
    for (const role of [member("member"), { ...member("owner"), activeOrganizationId: "different" }]) {
      expect((await approvals(request)).status).toBe(200);
      fetchMock.mockResolvedValueOnce(Response.json(role));
      expect((await approvals(request)).status).toBe(403);
      fetchMock.mockRejectedValueOnce(new Error("offline"));
      expect(await ownerOrRefusal(request, { lastKnown: true })).toMatchObject({ status: 503 });
    }
  });

  it("rejects duplicate and revoked sessions on both views", async () => {
    const token = sealSession({ dokployCookie: raw, email, iat: Date.now() - 1_000 });
    const request = browser(token);
    request.headers.append("cookie", "; " + SESSION_COOKIE + "=other");
    expect((await approvals(request)).status).toBe(401);
    endSessionsOf(email);
    expect(openSession(token)).toBeNull();
    expect((await approvals(browser(token))).status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses the encrypted service key after restart without granting it to a browser", async () => {
    putSecret("dokploy.system", serviceKey);
    const backend = async (_: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("x-api-key")).toBe(serviceKey);
      expect(headers.has("cookie")).toBe(false);
      return Response.json([]);
    };
    fetchMock.mockImplementationOnce(backend);
    expect((await deep()).status).toBe(200);
    await login();
    fetchMock.mockImplementationOnce(backend);
    await withSystemSession(async () => {
      await caller("project.all");
      expect((await verifySessionForRequest(browser())).session.dokployCookie).toBe(raw);
      expect((await approvals(browser())).status).toBe(200);
      expect((await approvals(browser(""))).status).toBe(401);
    });
  });

  it("reports an outstanding second factor without exposing a challenge cookie or owner email", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({}, { headers: { "set-cookie": "better-auth.two_factor=secret; Path=/" } }));
    const response = await deep();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false, dokploy: false, error: NEEDS_OWNER });
    expect(response.headers.has("set-cookie")).toBe(false);
  });
});

describe("Agent machine routes", () => {
  it.each(["/api/agent/door/mcp", "/api/agent/door/model/v1/responses", "/api/agent/mcp"])("separates browser and program credentials at %s", (path) => {
    const call = (headers: Record<string, string>) => proxy(new NextRequest(base + path, { method: "POST", headers }));
    const program = { authorization: "Bearer scoped-program-token" };
    expect(call({}).status).toBe(401);
    expect(call(program).headers.get("x-middleware-next")).toBe("1");
    expect(call({ ...program, cookie: "session=x" }).status).toBe(403);
    expect(call({ ...program, origin: base }).status).toBe(403);
    expect(call({ ...program, "next-action": "x" }).status).toBe(403);
    expect(call(program).headers.get("cache-control")).toBe("no-store");
  });

  it("only accepts one-time PUT tickets from programs, including at the route boundary", async () => {
    const token = "a".repeat(43);
    const url = base + "/api/agent/mcp/upload/" + token;
    expect(proxy(new NextRequest(url)).status).toBe(401);
    const browser = new NextRequest(url, { method: "PUT", headers: { origin: base } });
    expect(proxy(browser).status).toBe(403);
    expect((await upload(browser, { params: Promise.resolve({ token }) })).status).toBe(403);
    const program = new NextRequest(url, { method: "PUT" });
    expect(proxy(program).headers.get("x-middleware-next")).toBe("1");
    expect((await upload(program, { params: Promise.resolve({ token }) })).status).toBe(404);
  });
});
