import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ emit: vi.fn(), fetch: vi.fn(), cookie: "" }));
vi.mock("server-only", () => ({}));
vi.mock("./project-webhooks", () => ({ emitProjectWebhook: mocks.emit }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: mocks.cookie }) }) }));

import { POST } from "@/app/api/services/rollback/route";
import { rollbackDeploymentAction } from "@/app/actions";
import { sealSession } from "./session";

const body = { serviceId: "app", deploymentId: "old", currentDeploymentId: "current" };
const project = {
  projectId: "project", organizationId: "org", environments: [
    { environmentId: "env", applications: [{ applicationId: "app" }] },
  ],
};
const member = { role: "editor", organizationId: "org" };
const target = {
  applicationId: "app", deploymentId: "old", createdAt: "2026-12-10T07:00:00Z", status: "done", rollbackId: "registry-snapshot",
};
const current = { ...target, deploymentId: "current", createdAt: "2026-12-11T07:00:00Z", rollbackId: null };
const detail = { applicationId: "app", environmentId: "env", deployments: [current, target] };
const url = "https://dashboard.test/api/services/rollback";

function send(data: unknown = body, headers: Record<string, string> = {}) {
  const token = sealSession({ dokployCookie: "dokploy=caller", email: "caller@example.com" });
  return POST(new Request(url, {
    method: "POST", body: JSON.stringify(data),
    headers: { "Content-Type": "application/json", Origin: new URL(url).origin, Cookie: `switchyard_session=${token}`, ...headers },
  }));
}
function upstream(options: { tree?: unknown; user?: unknown; app?: unknown; status?: number } = {}) {
  mocks.fetch.mockImplementation(async (path: string) => {
    if (path.endsWith("/project.all")) return Response.json(options.tree ?? [project]);
    if (path.endsWith("/user.get")) return Response.json(options.user ?? member);
    if (path.endsWith("/application.one?applicationId=app")) return Response.json(options.app ?? detail);
    if (path.endsWith("/rollback.rollback")) {
      return new Response(options.status ? "sensitive upstream diagnostics" : null, { status: options.status ?? 200 });
    }
    throw new Error("Unexpected RPC");
  });
}
const mutations = () => mocks.fetch.mock.calls.filter(([, options]) => options.method === "POST");

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "rollback-tests");
  vi.stubGlobal("fetch", mocks.fetch);
  mocks.cookie = sealSession({ dokployCookie: "dokploy=framework", email: "framework@example.com" });
  mocks.emit.mockResolvedValue(undefined);
  upstream();
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("POST /api/services/rollback", () => {
  it("pins caller credentials, resolves the saved image from its deployment and sends one scoped event", async () => {
    const response = await send();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({ ok: true, deploymentId: "old" });
    for (const [, init] of mocks.fetch.mock.calls) expect(init.headers.Cookie).toBe("dokploy=caller");
    expect(mutations()).toEqual([[expect.stringMatching(/\/rollback\.rollback$/), expect.objectContaining({
      body: JSON.stringify({ rollbackId: "registry-snapshot" }), redirect: "error",
    })]]);
    expect(mocks.emit).toHaveBeenCalledExactlyOnceWith("project", "rollback", {
      serviceId: "app", deploymentId: "old", environmentId: "env",
    }, "org");
  });

  it("rejects cross-origin requests and missing or ambiguous sessions before contacting Dokploy", async () => {
    expect((await send(body, { Origin: "https://external.test", "Sec-Fetch-Site": "same-origin" })).status).toBe(403);
    expect((await send(body, { Cookie: "" })).status).toBe(401);
    expect((await send(body, { Cookie: `switchyard_session=${mocks.cookie}; switchyard_session=${mocks.cookie}` })).status).toBe(401);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it.each([
    { user: { ...member, role: "viewer" } }, { user: { ...member, organizationId: "different" } },
    { tree: [] }, { tree: [project, project] },
    { app: { ...detail, applicationId: "other" } }, { app: { ...detail, environmentId: "other" } },
    { app: { ...detail, deployments: [current, { ...target, applicationId: "other" }] } },
  ])("fails closed when membership or deployment scope cannot be verified ($#)", async (options) => {
    upstream(options);
    expect((await send()).status).toBe(403);
    expect(mutations()).toHaveLength(0);
    expect(mocks.emit).not.toHaveBeenCalled();
  });

  it.each([
    [{ rollbackId: "user-supplied" }, 400, "invalid"],
    [{ deploymentId: "/invalid" }, 400, "invalid"],
    [{ deploymentId: "foreign" }, 403, "forbidden"],
    [{ deploymentId: "current" }, 409, "active"],
    [{ currentDeploymentId: "stale" }, 409, "changed"],
  ] as const)("rejects an unsafe selection %o", async (changes, status, code) => {
    const response = await send({ ...body, ...changes });
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ code });
    expect(mutations()).toHaveLength(0);
  });

  it("returns actionable guidance without redeploying HEAD when the snapshot is unavailable", async () => {
    upstream({ app: { ...detail, deployments: [current, { ...target, rollbackId: null, commitHash: "abcd123" }] } });
    const response = await send();
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: "no_snapshot", error: expect.stringContaining("registry") });
    expect(mutations()).toHaveLength(0);
  });

  it.each([[401, 401], [403, 403], [500, 503]])("handles HTTP %s without leaking Dokploy output or announcing success", async (status, expected) => {
    upstream({ status });
    const response = await send();
    expect(response.status).toBe(expected);
    expect(await response.text()).not.toContain("sensitive");
    expect(mutations()).toHaveLength(1);
    expect(mocks.emit).not.toHaveBeenCalled();
  });

  it("never reports an accepted rollback as failed when a webhook is down", async () => {
    mocks.emit.mockRejectedValueOnce(new Error("Unavailable"));
    expect((await send()).status).toBe(200);
    expect(mutations()).toHaveLength(1);
  });
});

describe("history shortcut", () => {
  it("also requires an editor and resolves the exact deployment server-side", async () => {
    upstream({ user: { ...member, role: "viewer" } });
    expect(await rollbackDeploymentAction("old", "app")).toMatchObject({ ok: false });
    upstream();
    expect(await rollbackDeploymentAction("registry-snapshot", "app")).toMatchObject({ ok: false });
    expect(await rollbackDeploymentAction("old", "app", "changed")).toMatchObject({ ok: false });
    expect(mutations()).toHaveLength(0);
    expect(await rollbackDeploymentAction("old", "app", "current")).toEqual({ ok: true });
    expect(mutations()).toHaveLength(1);
  });
});
