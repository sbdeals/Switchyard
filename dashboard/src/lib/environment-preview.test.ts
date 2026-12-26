import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DELETE } from "../app/api/environments/preview/route";
import { EnvironmentPreviewBadge } from "../components/EnvironmentPreviewBadge";
import { previewLabel } from "./environment-preview";
import { recordPreview, withEnvironmentPreviews } from "./environment-preview-server";

const mocks = vi.hoisted(() => ({ verify: vi.fn(), role: vi.fn(), rpc: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("./dokploy", () => ({
  request: mocks.rpc,
  verifySessionForRequest: mocks.verify,
  roleForSession: mocks.role,
  withVerifiedSession: (_principal: unknown, run: () => Promise<unknown>) => run(),
}));
vi.mock("./docker", () => ({ listRuntimeStates: async () => ({ compose: new Map(), swarm: new Map() }) }));

const environmentId = "review";
const projectId = "project";
const organizationId = "org";
const scope = { projectId, organizationId, environmentId };
const stamp = Date.parse("2026-01-01T00:00:00Z");
const createdAt = new Date(stamp).toISOString();
const target = { projectId, environmentId, createdAt, name: "Preview 12", serviceIds: ["new-app"] };
const env = { environmentId, name: target.name, isDefault: false };
const project = { projectId, organizationId, name: "Demo", environments: [env] };
const service = { applicationId: "new-app", name: "Web", appName: "web-id" };
const full = { ...project, environments: [{ ...env, applications: [service] }] };
const mutations = () => mocks.rpc.mock.calls.filter(([, init]) => init?.method === "POST");
let directory: string;

function remove(body: unknown = target, origin = "https://dashboard.test") {
  return DELETE(new Request("https://dashboard.test/api/environments/preview", {
    method: "DELETE", headers: { origin, "content-type": "application/json", "sec-fetch-site": "same-origin" },
    body: JSON.stringify(body),
  }));
}

beforeEach(async () => {
  vi.resetAllMocks();
  directory = await mkdtemp(join(tmpdir(), "switchyard-preview-"));
  vi.stubEnv("SWITCHYARD_AGENT_KEY_FILE", join(directory, "agent.key"));
  await recordPreview(scope, { serviceIds: ["old-app"], label: "PR #12", ttlHours: 24 },
    [{ id: "new-app", kind: "application" }], stamp);
  mocks.verify.mockResolvedValue({ tree: [full] });
  mocks.role.mockResolvedValue("owner");
  let removed = false;
  mocks.rpc.mockImplementation(async (path) => {
    if (path === "project.all") return [full];
    if (path.startsWith("project.one?")) return removed ? project : full;
    if (path === "user.get") return { role: "owner" };
    if (path === "application.delete") removed = true;
    return {};
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

async function metadata(tree = [project]) {
  const [item] = await withEnvironmentPreviews([project], tree);
  return item.environments[0].preview;
}

describe("preview environments", () => {
  it("exposes only the label and UTC lifetime in the authorized workspace", async () => {
    const preview = await metadata();
    expect(preview).toEqual({ label: "PR #12", createdAt, expiresAt: "2026-01-02T00:00:00.000Z" });
    expect(previewLabel(preview, stamp)).toBe("Preview");
    expect(previewLabel(preview, stamp + 86_400_000)).toBe("Expired");
    expect(previewLabel({ createdAt }, stamp + 86_400_000)).toBe("Preview");
    expect(previewLabel()).toBe("");
    expect(await metadata([])).toBeUndefined();
    expect(await metadata([{ ...project, organizationId: "moved" }])).toBeUndefined();
    const html = renderToStaticMarkup(createElement(EnvironmentPreviewBadge, {
      projectId, environmentId, name: target.name, preview: preview!, services: [{ id: "new-app", name: "Web" }],
    }));
    expect(html).toContain("PR #12");
    expect(html).toContain("Tear down preview");
    expect(html).toContain("Web");
  });

  it("fails closed on unreadable metadata without blocking the workspace", async () => {
    const folder = join(directory, "environment-previews");
    const [file] = await readdir(folder);
    await writeFile(join(folder, file), "corrupt secret payload");
    expect(await metadata()).toBeUndefined();
    const response = await remove();
    expect(response.status).toBe(409);
    expect(await response.text()).not.toContain("secret");
    expect(mutations()).toEqual([]);
  });

  it("requires same-origin, verified owner/admin access before consulting inventory", async () => {
    expect((await remove(target, "https://forged.test")).status).toBe(403);
    expect(mocks.verify).not.toHaveBeenCalled();
    mocks.verify.mockRejectedValueOnce({ status: 401 }).mockResolvedValueOnce({ tree: [] });
    expect((await remove()).status).toBe(401);
    expect((await remove()).status).toBe(403);
    mocks.role.mockResolvedValue("editor");
    expect((await remove()).status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("rejects other environments, stale timestamps, unreviewed services and default environments", async () => {
    expect((await remove({ ...target, environmentId: "other" })).status).toBe(403);
    expect((await remove({ ...target, createdAt: new Date(stamp + 1).toISOString() })).status).toBe(409);
    expect((await remove({ ...target, serviceIds: [] })).status).toBe(409);
    mocks.verify.mockResolvedValueOnce({ tree: [{ ...full, environments: [{ ...full.environments[0], isDefault: true }] }] });
    expect((await remove()).status).toBe(403);
    mocks.verify.mockResolvedValueOnce({ tree: [full, { ...full, projectId: "other" }] });
    expect((await remove()).status).toBe(403);
    expect(mutations()).toEqual([]);
    expect(await metadata()).toBeDefined();
  });

  it("rejects later additions even if included in the client review", async () => {
    const extra = { applicationId: "newer-app", name: "Extra", appName: "extra-id" };
    const modified = { ...full, environments: [{ ...env, applications: [service, extra] }] };
    mocks.verify.mockResolvedValue({ tree: [modified] });
    mocks.rpc.mockImplementation(async (path) => path === "project.all" ? [modified]
      : path === "user.get" ? { role: "owner" } : modified);
    expect((await remove({ ...target, serviceIds: ["new-app", "newer-app"] })).status).toBe(409);
    expect(mutations()).toEqual([]);
    expect(await metadata()).toBeDefined();
  });

  it("preserves the environment if someone adds a service during teardown", async () => {
    let removed = false;
    mocks.rpc.mockImplementation(async (path) => {
      if (path === "project.all") return [full];
      if (path === "user.get") return { role: "owner" };
      if (path === "application.delete") removed = true;
      return removed ? { ...project, environments: [{ ...env, applications: [{ applicationId: "later" }] }] } : full;
    });
    expect((await remove()).status).toBe(409);
    expect(mutations().map(([path]) => path)).toEqual(["application.delete"]);
    expect(await metadata()).toBeDefined();
  });

  it("serializes duplicate clicks, removes reviewed resources and forgets the metadata", async () => {
    const responses = await Promise.all([remove(), remove()]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(mutations()).toEqual([
      ["application.delete", { method: "POST", body: { applicationId: "new-app" } }],
      ["environment.remove", { method: "POST", body: { environmentId } }],
    ]);
    expect(await metadata()).toBeUndefined();
  });
});
