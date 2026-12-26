import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { proxy } from "@/proxy";
import { request as dokploy } from "../dokploy";
import { sealSession } from "../session";
import { json, platformActor, platformRoute, readBody, readJson } from "./api";

vi.mock("server-only", () => ({}));
vi.mock("../docker", () => ({}));

const backend = vi.fn();
const origin = "https://dashboard.test";
const id = "ce640aac-04ed-41b8-b4fa-ba558341994b";
const endpoint = "/api/workflows/" + id + "/webhook?scope=" + "a".repeat(64);
const machine = {
  "content-type": "application/json",
  "x-switchyard-timestamp": "1798000000",
  "x-switchyard-signature": "sha256=" + "1".repeat(64),
};

function token(name: string) {
  return "switchyard_session=" + sealSession({ email: "display@site.test", dokployCookie: "session=" + name });
}

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "integration-test-only");
  vi.stubGlobal("fetch", backend);
  backend.mockImplementation(async (url: string) => url.endsWith("project.all")
    ? Response.json([]) : Response.json({ role: "admin", organizationId: "org", userId: "alice" }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("platform membership", () => {
  it("uses the verified caller for nested RPCs and keeps their credentials out of the actor", async () => {
    const request = new Request(origin, { headers: { cookie: token("alice") } });
    const response = await platformRoute(request, "manage", async actor => {
      await dokploy("user.get");
      return json(actor);
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ role: "admin", scope: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(backend).toHaveBeenCalledTimes(3);
    expect(backend.mock.calls[2][1].headers.Cookie).toBe("session=alice");
  });

  it("refuses inconsistent organization grants before entering the handler", async () => {
    const request = new Request(origin, { headers: { cookie: token("alice") } });
    const handle = vi.fn(async () => json({}));
    for (const [project, active] of [["other", "org"], ["org", "other"], ["org", ""]]) {
      backend.mockResolvedValueOnce(Response.json([{ projectId: "p", organizationId: project, environments: [] }]))
        .mockResolvedValueOnce(Response.json({ role: "admin", userId: "alice", organizationId: "org", activeOrganizationId: active }));
      expect((await platformRoute(request, "manage", handle)).status).toBe(403);
    }
    expect(handle).not.toHaveBeenCalled();
  });

  it("refuses contradictory origin evidence on platform writes", async () => {
    const request = new Request(origin, {
      method: "POST", headers: { cookie: token("alice"), origin: "https://other.test", "sec-fetch-site": "same-origin" },
    });
    expect(await platformActor(request, "manage")).toMatchObject({ status: 403 });
    expect(backend).not.toHaveBeenCalled();
  });

  it("uses only the caller's backend cookie and refuses redirects on both membership checks", async () => {
    const actor = await platformActor(new Request(origin, { headers: { cookie: token("alice") } }), "manage");
    expect(actor).toEqual({ role: "admin", scope: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(backend.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(["/api/project.all", "/api/user.get"]);
    for (const [, init] of backend.mock.calls) {
      expect(init).toMatchObject({ headers: { Cookie: "session=alice" }, redirect: "error", cache: "no-store" });
    }
  });

  it("rejects ambiguous cookies before Next and the API could choose different accounts", async () => {
    for (const extra of [token("bob"), "switchyard_session", "switchyard_session =x"]) {
      const request = new Request(origin, { headers: { cookie: token("alice") + "; " + extra } });
      expect(await platformActor(request, "manage")).toMatchObject({ status: 401 });
    }
    expect(backend).not.toHaveBeenCalled();
  });

  it.each([null, { role: "admin", userId: "u" }, { role: "owner", id: "m", organizationId: "o" },
    { role: "unexpected", userId: "u", organizationId: "o" }])("denies incomplete membership %o", async member => {
    backend.mockResolvedValueOnce(Response.json([])).mockResolvedValueOnce(Response.json(member));
    const request = new Request(origin, { headers: { cookie: token("alice") } });
    expect(await platformActor(request, "catalog")).toMatchObject({ status: 403 });
  });

  it("caps chunked bodies, rejects invalid UTF-8 and prototype keys without reflecting payloads", async () => {
    for (const body of ['{"secret":"private"', '{"secret":{"__proto__":{"x":1}}}', '{"constructor":{}}',
      '{"prototype":"private"}', " ".repeat(128 * 1024) + "{}", Uint8Array.of(0x22, 0x80, 0x22)]) {
      const req = new Request(origin, {
        method: "POST", body, headers: { cookie: token("alice"), origin, "content-type": "application/json" },
      });
      const response = await platformRoute(req, "manage", async () => json(await readJson(req)));
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain("private");
    }
    const exact = "\uFEFF{\"subject\":\"café\"}";
    expect(await readBody(new Request(origin, { method: "POST", headers: machine, body: exact }))).toBe(exact);
  });
});

describe("platform proxy", () => {
  const send = (path: string, extra = {}, method = "POST") =>
    proxy(new NextRequest(origin + path, { method, headers: { ...machine, ...extra } }));

  it("admits detached deliveries only to the dedicated POST verifier", () => {
    expect(send(endpoint).headers.get("x-middleware-next")).toBe("1");
    for (const header of ["authorization", "cookie", "sec-fetch-site", "sec-fetch-mode", "origin", "referer", "next-action"]) {
      expect(send(endpoint, { [header]: "untrusted" }).headers.has("x-middleware-next")).toBe(false);
    }
    for (const path of [endpoint + "&scope=bad", endpoint.replace("scope", "actor"), endpoint.replace("webhook", "rotate"),
      endpoint.replace("webhook", "webhook/extra"), endpoint.replace(id, "dry-run"),
      endpoint.replace("41b8-b4fa", "51b8-b4fa"), endpoint.replace("41b8-b4fa", "41b8-f4fa"), "/api/workflows"]) {
      expect(send(path).status).toBe(403);
    }
    expect(send(endpoint, {}, "PUT").status).toBe(403);
    expect(send(endpoint, { "x-switchyard-signature": "x" }).status).toBe(403);
    expect(send(endpoint, { origin }).status).toBe(401);
  });

  it.each(["workflows", "site-publisher", "ops-center", "dr-backups", "vertical-stacks"])(
    "keeps /api/%s private and origin protected", name => {
      const path = "/api/" + name;
      expect(send(path, {}, "GET").status).toBe(401);
      expect(send(path, { cookie: token("alice") }).status).toBe(403);
      expect(send(path, { cookie: token("alice"), origin: "https://other.test" }).status).toBe(403);
      expect(send(path, { cookie: token("alice"), origin }).headers.get("x-middleware-next")).toBe("1");
    });
});
