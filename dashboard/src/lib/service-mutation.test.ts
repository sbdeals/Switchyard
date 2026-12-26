import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serviceMutation } from "../app/api/services/access";
import { applicationScope, request, listSchedules } from "./dokploy";
import { sealSession, SESSION_COOKIE } from "./session";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: () => { throw new Error("Unexpected cookie lookup"); } }));

const upstream = vi.fn();
const tree = [{
  projectId: "project", organizationId: "org",
  environments: [{ environmentId: "env", applications: [{ applicationId: "app" }] }],
}];
const apply = vi.fn();
function invoke(options: { duplicate?: boolean; origin?: string; body?: unknown } = {}) {
  const session = sealSession({ email: "editor@example.test", dokployCookie: "user=editor" });
  const req = new Request("https://dashboard.test/api/services/config", {
    method: "POST",
    headers: {
      "content-type": "application/json", origin: options.origin ?? "https://dashboard.test",
      "sec-fetch-site": "same-origin",
      cookie: SESSION_COOKIE + "=" + session + (options.duplicate ? "; " + SESSION_COOKIE + "=second" : ""),
    },
    body: JSON.stringify(options.body ?? { serviceId: "app" }),
  });
  return serviceMutation(req, async ({ serviceId }, principal) => {
    if (typeof serviceId !== "string") return Response.json({}, { status: 400 });
    const scope = applicationScope(principal.tree, serviceId);
    await request("application.one?applicationId=app");
    apply(scope);
    return Response.json({ ok: true });
  });
}

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-only-secret");
  vi.stubGlobal("fetch", upstream);
  upstream.mockImplementation(async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get("cookie")).toBe("user=editor");
    if (url.endsWith("/project.all")) return Response.json(tree);
    if (url.endsWith("/user.get")) return Response.json({ role: "editor", organizationId: "org" });
    if (url.endsWith("/application.one?applicationId=app")) return Response.json({});
    throw new Error("Unexpected request");
  });
});
afterEach(() => { vi.resetAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("service mutations by application ID", () => {
  it("revalidates ownership and uses only the session that supplied the grant", async () => {
    expect((await invoke()).status).toBe(200);
    expect(apply).toHaveBeenCalledWith({ projectId: "project", environmentId: "env", organizationId: "org" });
    upstream.mockResolvedValueOnce(Response.json([]));
    expect((await invoke()).status).toBe(403);
    upstream.mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect((await invoke()).status).toBe(401);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("rejects a cross-origin POST, ambiguous cookies and an invalid body before any RPC", async () => {
    expect((await invoke({ origin: "https://other.test" })).status).toBe(403);
    expect((await invoke({ duplicate: true })).status).toBe(401);
    expect((await invoke({ body: [] })).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([{ role: "owner", organizationId: "other" }, { role: "member", organizationId: "org" }])(
    "denies mismatched membership %o", async member => {
      upstream.mockResolvedValueOnce(Response.json(tree)).mockResolvedValueOnce(Response.json(member));
      expect((await invoke()).status).toBe(403);
      expect(apply).not.toHaveBeenCalled();
    },
  );

  it("denies ambiguous or conflicting service and environment bindings", async () => {
    const [project] = tree;
    const [env] = project.environments;
    for (const environments of [
      [env, { ...env, environmentId: "second" }], [env, { ...env, applications: [] }],
      [{ ...env, projectId: "other" }], [{ ...env, applications: [{ applicationId: "app", environmentId: "other" }] }],
      [{ ...env, applications: [{ applicationId: "app", environment: { project: { organizationId: "other" } } }] }],
    ]) {
      upstream.mockResolvedValueOnce(Response.json([{ ...project, environments }]));
      expect((await invoke()).status).toBe(403);
    }
    expect(apply).not.toHaveBeenCalled();
  });

  it("does not accept a schedule that belongs to another service", async () => {
    const cookie = sealSession({ email: "editor@example.test", dokployCookie: "user=editor" });
    const req = new Request("https://dashboard.test/", {
      method: "POST", body: "{}", headers: {
        cookie: SESSION_COOKIE + "=" + cookie, origin: "https://dashboard.test", "content-type": "application/json",
      },
    });
    upstream.mockResolvedValueOnce(Response.json(tree))
      .mockResolvedValueOnce(Response.json({ role: "editor", organizationId: "org" }))
      .mockResolvedValueOnce(Response.json([{ applicationId: "other", scheduleId: "schedule" }]));
    expect((await serviceMutation(req, async () => Response.json(await listSchedules("app")))).status).toBe(403);
  });
});
