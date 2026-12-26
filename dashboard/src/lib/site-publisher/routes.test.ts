import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/site-publisher/route";
import { GET as preview } from "@/app/api/site-publisher/preview/route";
import { sealSession } from "@/lib/session";

const { workspace, resolve, backend, saveBuilder, deploy, rollback } = vi.hoisted(() => ({
  workspace: vi.fn(), resolve: vi.fn(), backend: vi.fn(),
  saveBuilder: vi.fn(), deploy: vi.fn(), rollback: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/docker", () => ({}));
vi.mock("@/lib/domain-status-network", () => ({ domainStatusNetwork: { resolve } }));
vi.mock("@/lib/builder-auto", () => ({ saveChosenAppBuilder: saveBuilder }));
vi.mock("@/lib/dokploy", async (original) => ({
  ...await original<typeof import("@/lib/dokploy")>(),
  loadWorkspace: workspace,
  applyDeployOptions: deploy,
  rollbackToDeployment: rollback,
}));

const origin = "https://dashboard.test";
const path = "/api/site-publisher";
const previewCommand = JSON.stringify({ action: "preview", appId: "app", domainId: "domain", minutes: 5 });
const account = () => ({ userId: "alice", organizationId: "org", role: "admin" });
let actor = account();
function request(url = path, body?: string, source = origin, token = sealSession({
  dokployCookie: "dokploy=test", email: "alice@example.test",
})) {
  return new Request(origin + url, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      cookie: `switchyard_session=${token}`, origin: source, "content-type": "application/json",
      "x-role": "owner",
    },
    body,
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  actor = account();
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "publisher-test");
  vi.stubEnv("SWITCHYARD_STORE_URL", "");
  vi.stubGlobal("fetch", backend);
  backend.mockImplementation(async (url: string, init: RequestInit) => {
    if (new Headers(init.headers).get("cookie") !== "dokploy=test") return new Response(null, { status: 401 });
    if (url.endsWith("/api/project.all")) return Response.json([{
      projectId: "p", organizationId: "org",
      environments: [{ environmentId: "e", applications: [{ applicationId: "app" }] }],
    }]);
    if (url.endsWith("/api/user.get")) return Response.json(actor);
    throw new Error("Unexpected request");
  });
  workspace.mockResolvedValue({
    services: [{
      id: "app", projectId: "p", environmentId: "e", name: "Shop", kind: "application", status: "done", sourceType: "github",
      env: "PASSWORD=private-value",
      domains: [{ domainId: "domain", host: "example.org", https: true, path: "/" }],
      deployments: [
        { deploymentId: "dep", status: "done", createdAt: "2026-01-01T00:00:00Z", rollbackId: null },
        { deploymentId: "old", status: "done", createdAt: "2025-01-01T00:00:00Z", rollbackId: "private-value" },
      ],
    }],
  });
  resolve.mockResolvedValue(["8.8.8.8"]);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe.each([
  { name: "overview", invoke: GET, url: path, body: undefined },
  { name: "command", invoke: POST, url: path, body: previewCommand },
  { name: "preview", invoke: preview, url: path + "/preview?token=x", body: undefined },
])("publisher $name authorization", ({ invoke, url, body }) => {
  it("rejects a forged session before accessing Dokploy", async () => {
    const response = await invoke(request(url, body, origin, "forged"));
    expect(response.status).toBe(401);
    expect(backend).not.toHaveBeenCalled();
    expect(workspace).not.toHaveBeenCalled();
  });

  it("checks the current role before looking up services, even with an owner header", async () => {
    actor.role = "member";
    const response = await invoke(request(url, body));
    expect(response.status).toBe(403);
    expect(workspace).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe("publisher API", () => {
  it("returns only the safe view, with no cacheable configuration or rollback handles", async () => {
    const response = await GET(request());
    expect(response.headers.get("cache-control")).toContain("no-store");
    const data = await response.json();
    expect(data).toMatchObject({ apps: [{ id: "app", domains: [{ url: "https://example.org/" }] }] });
    expect(JSON.stringify(data)).not.toContain("private-value");
  });

  it("rejects cross-site commands with a valid cookie", async () => {
    const response = await POST(request(path, previewCommand, "https://elsewhere.test"));
    expect(response.status).toBe(403);
    expect(workspace).not.toHaveBeenCalled();
  });

  it("queues a preset build, then refuses further publishes after a role downgrade", async () => {
    const body = JSON.stringify({ action: "publish", appId: "app", framework: "static", output: "public" });
    const response = await POST(request(path, body));
    expect(await response.json()).toMatchObject({ apps: [{ id: "app", busy: true }] });
    expect(saveBuilder).toHaveBeenCalledWith("app", expect.objectContaining({ buildType: "static", publishDirectory: "public" }));
    expect(deploy).toHaveBeenCalledWith("app", { kind: "deploy" });
    actor.role = "member";
    expect((await POST(request(path, body))).status).toBe(403);
    expect(saveBuilder).toHaveBeenCalledTimes(1);
    expect(deploy).toHaveBeenCalledTimes(1);
  });

  it("resolves a rollback handle server-side, scoped to a currently accessible application", async () => {
    const body = (appId: string) => JSON.stringify({ action: "rollback", appId, releaseId: "old" });
    expect((await POST(request(path, body("other")))).status).toBe(404);
    expect(rollback).not.toHaveBeenCalled();
    const response = await POST(request(path, body("app")));
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain("private-value");
    expect(rollback).toHaveBeenCalledExactlyOnceWith("private-value");
  });

  it.each([
    '{"private-value":',
    '{"action":"probe","appId":"app","domainId":"domain","threshold":2,"url":"http://169.254.169.254/private-value"}',
    '{"action":"publish","appId":"app","framework":"static","output":"../private-value"}',
    '{"action":"rollback","appId":"app","releaseId":"release","__proto__":{"private-value":true}}',
  ])("rejects malformed or injected commands before accessing any application", async (body) => {
    const response = await POST(request(path, body));
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain("private-value");
    expect(workspace).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("withholds unexpected backend errors", async () => {
    workspace.mockRejectedValue(new Error("private-value"));
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("private-value");
  });
});

async function previewUrl(): Promise<string> {
  const response = await POST(request(path, previewCommand));
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  return (await response.json()).preview.url;
}

describe("publisher preview links", () => {
  it("redirects only to the bound domain without forwarding a referrer or caching the link", async () => {
    const response = await preview(request(await previewUrl()));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("https://example.org/");
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await response.text()).toBe("");
  });

  it.each(["", "?token=a&token=b", "?token=x&next=https://elsewhere.test", "?token=" + "x".repeat(337)])(
    "rejects missing, ambiguous and oversized queries", async (query) => {
      const response = await preview(request(path + "/preview" + query));
      expect(response.status).toBe(400);
      expect(response.headers.has("location")).toBe(false);
      expect(workspace).not.toHaveBeenCalled();
    },
  );

  it("invalidates signed previews after account changes or a private DNS answer", async () => {
    const url = await previewUrl();
    actor.userId = "bob";
    const other = await preview(request(url));
    expect(other.status).toBe(404);
    expect(other.headers.has("location")).toBe(false);
    actor = account();
    resolve.mockResolvedValue(["8.8.8.8", "127.0.0.1"]);
    const blocked = await preview(request(url));
    expect(blocked.status).toBe(404);
    expect(blocked.headers.has("location")).toBe(false);
  });
});
