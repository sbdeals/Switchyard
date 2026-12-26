import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/site-publisher/directory/route";
import { sealSession } from "@/lib/session";

const { workspace, backend } = vi.hoisted(() => ({ workspace: vi.fn(), backend: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/docker", () => ({}));
vi.mock("@/lib/dokploy", async original => ({
  ...await original<typeof import("@/lib/dokploy")>(), loadWorkspace: workspace,
}));

const origin = "https://dashboard.test";
const actor = { userId: "alice", role: "admin", organizationId: "" };
const domain = { domainId: "domain", host: "", https: true, path: "/" };
const restricted = { visibility: "restricted", teams: ["sales"] };
const validId = "a".repeat(64);
let directory: string;

function request(body?: unknown, source = origin) {
  const token = sealSession({ dokployCookie: "dokploy=test", email: "display@example.test" });
  return new Request(origin + "/api/site-publisher/directory", {
    method: body === undefined ? "GET" : "POST",
    headers: {
      cookie: `switchyard_session=${token}`, origin: source,
      "content-type": "application/json", "x-role": "owner",
    },
    body: JSON.stringify(body),
  });
}

beforeEach(async () => {
  vi.resetAllMocks();
  directory = await mkdtemp(join(process.cwd(), ".site-directory-test-"));
  vi.stubEnv("SWITCHYARD_AGENT_KEY_FILE", join(directory, "key"));
  Object.assign(actor, { userId: "alice", role: "admin", organizationId: "org" });
  domain.host = "shop.example.org";
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "directory-test");
  vi.stubEnv("SWITCHYARD_STORE_URL", "");
  vi.stubGlobal("fetch", backend);
  backend.mockImplementation(async (url: string, init: RequestInit) => {
    if (new Headers(init.headers).get("cookie") !== "dokploy=test") return new Response(null, { status: 401 });
    if (url.endsWith("/api/user.get")) return Response.json(actor);
    if (url.endsWith("/api/project.all")) return Response.json([{
      projectId: "p", organizationId: actor.organizationId,
      environments: [{ environmentId: "e", applications: [{ applicationId: "app" }] }],
    }]);
    throw new Error("Unexpected request");
  });
  workspace.mockResolvedValue({
    projects: [{ projectId: "p", name: "Shop", environments: [{ environmentId: "e", name: "Prod" }] }],
    services: [{
      id: "app", projectId: "p", environmentId: "e", kind: "application", name: "Sales portal",
      status: "done", sourceType: "github", security: [], env: "PASSWORD=private-value",
      domains: [domain, { ...domain, domainId: "secret", path: "/private-value" },
        { ...domain, domainId: "unsafe", host: "user@unsafe.example.org" }],
      deployments: [{ deploymentId: "dep", status: "done", createdAt: "2026-01-01T00:00:00Z", rollbackId: "private-value" }],
    }],
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

async function readSite() {
  const response = await GET(request());
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  const data = await response.json();
  expect(data.canManage).toBe(["admin", "owner"].includes(actor.role));
  expect(JSON.stringify(data)).not.toContain("private-value");
  expect(data.projects).toMatchObject([{ id: "p", name: "Shop", sites: [{
    id: expect.stringMatching(/^[a-f0-9]{64}$/), url: `https://${domain.host}/`,
  }] }]);
  return data.projects[0].sites[0];
}

describe("project site directory", () => {
  it("groups LAN and Compose sites by project and keeps empty projects selectable", async () => {
    workspace.mockResolvedValue({
      projects: [
        { projectId: "p", name: "Local tools" }, { projectId: "q", name: "Remote tools" },
        { projectId: "empty", name: "New project" },
      ],
      services: [
        {
          id: "app", projectId: "p", environmentId: "e", name: "Operations", kind: "application",
          security: [{ username: "private-value" }],
          domains: [{ ...domain, host: "ops.local", https: false }, { ...domain, domainId: "trigger", path: "/hooks/token" }],
        },
        {
          id: "stack", projectId: "q", environmentId: "e2", name: "Backend", kind: "compose",
          domains: [{ ...domain, host: "console.example.org", serviceName: "console" }],
        },
      ],
    });
    const response = await GET(request());
    const data = await response.json();
    expect(data.projects).toMatchObject([
      { id: "p", sites: [{ name: "Operations", url: "http://ops.local/", access: { visibility: "private" },
        application: { id: "app", basicAuth: true } }] },
      { id: "q", sites: [{ name: "Backend · console", url: "https://console.example.org/" }] },
      { id: "empty", sites: [] },
    ]);
    expect(data.projects[1].sites[0]).not.toHaveProperty("application");
    expect(JSON.stringify(data)).not.toMatch(/private-value|hooks\/token/);
  });

  it.each(["owner", "admin"])("shares %s changes with members only in the same organization", async role => {
    actor.role = role;
    const { id } = await readSite();
    expect((await POST(request({ id, ...restricted }))).status).toBe(200);
    Object.assign(actor, { userId: "bob", role: "member" });
    const sharedSite = await readSite();
    expect(sharedSite.access).toMatchObject(restricted);
    expect(sharedSite).not.toHaveProperty("application");
    actor.organizationId += "-other";
    expect((await readSite()).access.visibility).toBe("public");
  });

  it.each(["member", "editor", "viewer"])("gives a %s read-only access despite a forged owner header", async role => {
    actor.role = role;
    const { id } = await readSite();
    workspace.mockClear();
    expect((await POST(request({ id, ...restricted }))).status).toBe(403);
    expect(workspace).not.toHaveBeenCalled();
  });

  it("rejects stale bindings and keeps their access settings off replacement sites", async () => {
    const { id } = await readSite();
    const body = { id, visibility: "private", teams: [] };
    expect((await POST(request(body))).status).toBe(200);
    expect((await readSite()).access.visibility).toBe("private");
    domain.host = "new.example.org";
    expect((await POST(request(body))).status).toBe(404);
    expect((await readSite()).access.visibility).toBe("public");
  });

  it("rejects unknown roles and unknown site IDs", async () => {
    expect((await POST(request({ id: validId, ...restricted }))).status).toBe(404);
    actor.role = "unverified";
    expect((await GET(request())).status).toBe(403);
  });

  it("rejects unverified sessions and cross-origin updates before querying the workspace", async () => {
    const forged = request();
    forged.headers.set("cookie", "switchyard_session=forged");
    expect((await GET(forged)).status).toBe(401);
    expect((await POST(request({ id: validId, ...restricted }, "https://other.test"))).status).toBe(403);
    expect(backend).not.toHaveBeenCalled();
    expect(workspace).not.toHaveBeenCalled();
  });

  it.each([
    { id: "../site" }, { visibility: "unknown" }, { visibility: "private" }, { visibility: "public" },
    { teams: [] }, { teams: ["sales", "sales"] }, { teams: ["admin"] }, { teams: ["other"] },
    { teams: "sales" }, { role: "owner" }, { url: "https://private-value.example.org/" },
  ])("rejects invalid delegation %j without reflecting inputs", async patch => {
    const response = await POST(request({ id: validId, ...restricted, ...patch }));
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain("private-value");
    expect(workspace).not.toHaveBeenCalled();
  });
});
