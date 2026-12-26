import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DELETE, GET, POST, PUT, PATCH } from "@/app/api/projects/[projectId]/feature-flags/route";
import { sealSession } from "./session";

vi.mock("server-only", () => ({}));

const origin = "http://dashboard.test";
const flag = { key: "checkout", enabled: true, percentage: 0, overrides: { stage: true } };
const network = vi.fn<typeof fetch>();
const handlers = { GET, POST, PUT, PATCH, DELETE };
let root: string;
let cookie: string;
let organizationId: string;
let role: string;
let environments: string[];

async function call(method: keyof typeof handlers, input?: unknown, query = "", projectId = "shop", extra = {}) {
  const request = new Request(origin + "/api/projects/" + projectId + "/feature-flags" + query, {
    method,
    headers: { cookie, origin, "Content-Type": "application/json", ...extra },
    body: JSON.stringify(input),
  });
  const response = await handlers[method](request, { params: Promise.resolve({ projectId }) });
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const text = await response.text();
  expect(text).not.toMatch(/canary|dokploy=|user-42/);
  return { status: response.status, data: JSON.parse(text) };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "project-flags-"));
  vi.stubEnv("SWITCHYARD_AGENT_KEY_FILE", join(root, "agent.key"));
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-canary");
  cookie = "switchyard_session=" + sealSession({ email: "x@example.test", dokployCookie: "dokploy=canary" });
  role = "editor";
  organizationId = "org";
  environments = ["stage", "prod"];
  vi.stubGlobal("fetch", network.mockReset().mockImplementation(async (url, init) => {
    expect(new Headers(init?.headers).get("cookie")).toBe("dokploy=canary");
    if (String(url).endsWith("/api/project.all")) return Response.json(["shop", "other"].map(projectId => ({
      projectId, organizationId, environments: environments.map(environmentId => ({ environmentId, projectId })),
    })));
    if (String(url).endsWith("/api/user.get")) return Response.json({ role, activeOrganizationId: organizationId });
    throw new Error("Unexpected upstream request.");
  }));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

describe("authenticated flag API", () => {
  it("persists project rules and evaluates scoped JSON snapshots", async () => {
    expect((await call("POST", flag)).status).toBe(201);
    expect((await call("POST", flag)).status).toBe(409);
    expect((await call("GET")).data).toEqual({
      projectId: "shop", environmentId: null, flags: [flag], values: { checkout: false },
      canEdit: true, SWITCHYARD_FLAGS: '{"checkout":false}',
    });
    const query = "?environmentId=stage&subject=user-42";
    expect((await call("GET", undefined, query)).data).toMatchObject({
      environmentId: "stage", values: { checkout: true }, SWITCHYARD_FLAGS: '{"checkout":true}',
    });
    expect((await call("PUT", { ...flag, enabled: false })).status).toBe(200);
    expect((await call("GET", undefined, query)).data.values).toEqual({ checkout: false });
    expect((await call("DELETE", undefined, "?key=checkout")).status).toBe(200);
    expect((await call("PUT", flag)).status).toBe(404);
    expect((await call("DELETE", undefined, "?key=checkout")).status).toBe(404);
    expect((await call("GET")).data.flags).toEqual([]);
  });

  it("toggles only the kill switch, preserving newer rollout settings", async () => {
    await call("POST", flag);
    await call("PUT", { ...flag, percentage: 72 });
    const query = "?key=checkout";
    const result = await call("PATCH", { enabled: false }, query);
    expect(result.data.flags).toEqual([{ ...flag, enabled: false, percentage: 72 }]);
    expect((await call("PATCH", { enabled: true, percentage: 14 }, query)).status).toBe(400);
    expect((await call("PATCH", { enabled: 1 }, query)).status).toBe(400);
  });

  it("rechecks project and organization even after a successful read", async () => {
    await call("POST", flag);
    expect((await call("GET", undefined, "", "other")).data.flags).toEqual([]);
    expect((await call("GET", undefined, "", "absent")).status).toBe(403);
    organizationId = "new";
    expect((await call("GET")).data.flags).toEqual([]);
    network.mockResolvedValueOnce(Response.json([{ projectId: "shop", organizationId: "old", environments: [] }]));
    expect((await call("GET")).status).toBe(403);
    network.mockResolvedValueOnce(new Response("canary", { status: 401 }));
    expect((await call("GET")).status).toBe(401);
  });

  it("filters hidden rules and preserves them on edits to visible overrides", async () => {
    await call("POST", flag);
    environments = ["prod"];
    expect((await call("GET", undefined, "?environmentId=stage")).status).toBe(403);
    expect((await call("GET")).data.flags).toEqual([{ ...flag, overrides: {} }]);
    expect((await call("PUT", flag)).status).toBe(403);
    expect((await call("PUT", { ...flag, overrides: { prod: false } })).status).toBe(200);
    environments.push("stage");
    expect((await call("GET")).data.flags[0].overrides).toEqual({ prod: false, stage: true });
  });

  it("permits read-only members to evaluate but denies all mutations", async () => {
    await call("POST", flag);
    role = "member";
    expect((await call("GET")).data).toMatchObject({ canEdit: false, flags: [flag] });
    expect((await call("POST", flag)).status).toBe(403);
    expect((await call("PUT", flag)).status).toBe(403);
    expect((await call("PATCH", { enabled: false }, "?key=checkout")).status).toBe(403);
    expect((await call("DELETE", undefined, "?key=checkout")).status).toBe(403);
  });

  it("fails closed on an unrecognized membership or ambiguous environment grant", async () => {
    role = "unknown";
    expect((await call("GET")).status).toBe(403);
    role = "admin";
    environments.push("stage");
    expect((await call("POST", flag)).status).toBe(403);
    expect(await readdir(root)).toEqual([]);
  });

  it("rejects cross-origin writes and ambiguous or forged cookies before effects", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
      expect((await call(method, undefined, "", "shop", { origin: "https://other.test", "sec-fetch-site": "same-origin" })).status).toBe(403);
    }
    expect((await call("GET", undefined, "", "shop", { cookie: cookie + "; " + cookie })).status).toBe(401);
    cookie = "switchyard_session=forged";
    expect((await call("GET")).status).toBe(401);
    expect(network).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual([]);
  });

  it("limits input, checks query ambiguity and rejects extra or invalid fields", async () => {
    for (const input of [
      { percentage: -1 }, { percentage: 101 }, { percentage: 0.4 }, { enabled: 1 }, { key: "__proto__" },
      { overrides: { prod: 1 } }, { overrides: { ["__proto__"]: true } }, { extra: "canary" }, { key: "a".repeat(25000) },
    ]) expect((await call("POST", { ...flag, ...input })).status).toBe(400);
    for (const query of ["?environmentId=", "?subject=", "?subject=a&subject=b", "?subject=%00", "?unknown=canary"]) {
      expect((await call("GET", undefined, query)).status).toBe(400);
    }
    expect((await call("GET")).data.flags).toEqual([]);
  });

  it("serializes concurrent writes and fails closed on corrupt storage", async () => {
    await Promise.all(["first", "second"].map(key => call("POST", { ...flag, key })));
    expect((await call("GET")).data.flags).toHaveLength(2);
    const directory = join(root, "feature-flags");
    const [file] = await readdir(directory);
    await writeFile(join(directory, file), '[{"secret":"canary"}]');
    expect((await call("POST", flag)).status).toBe(503);
    expect((await call("GET")).status).toBe(503);
  });
});
