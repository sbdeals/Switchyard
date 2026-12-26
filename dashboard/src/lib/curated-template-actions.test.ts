import { mkdtemp, rm } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createComposeAction, listTemplatesAction, quickDeployCuratedTemplateAction, quickDeployTemplateAction,
} from "@/app/actions";
import { STARTER_COMPOSE } from "./dokploy";
import { CURATED_TEMPLATES } from "./switchyard-templates";
import { parseEnvironment } from "./validation";

const openSession = vi.hoisted(() => vi.fn());
vi.mock("server-only", () => ({}));
vi.mock("./docker", () => ({}));
vi.mock("./session", () => ({ SESSION_COOKIE: "test-session", openSession }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => ({ value: "sealed-user-cookie" }) }),
}));

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(".template-action-test-");
  vi.stubEnv("SWITCHYARD_PENDING_CHANGES_DIR", directory);
  openSession.mockReturnValue({ dokployCookie: "current-user" });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

// Exercise the real Dokploy client, including the reads around pending changes,
// authentication, variable preparation and upstream error redaction.
function mockDokploy(failAt?: string, environments = ["chosen", "existing"], role: unknown = "editor") {
  const writes: { path: string; body: Record<string, string> }[] = [];
  const stack = { composeId: "new-stack", composeFile: "", env: "" };
  const queued: string[] = [];
  const request = vi.fn(async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.slice("/api/".length);
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (init.method === "POST") writes.push({ path, body });
    if (path === failAt) {
      const echoed = body.env ?? stack.env;
      return Response.json({ message: `Failed to provision ${echoed}` }, { status: 500 });
    }
    switch (path) {
      case "user.get": return Response.json({ role });
      case "project.all": {
        const ids = writes.some((w) => w.path === "project.create") ? ["default-env"] : environments;
        return Response.json(ids.length ? [{
          projectId: "project", name: "My Project", environments: ids.map((environmentId) => ({ environmentId, name: environmentId })),
        }] : []);
      }
      case "project.create": return Response.json({});
      case "compose.create":
      case "compose.deployTemplate": return Response.json(stack);
      case "compose.templates": return Response.json([{ id: "community", name: "Example", logo: "example.svg" }]);
      case "compose.one": return Response.json(stack);
      case "compose.update":
      case "compose.saveEnvironment":
        Object.assign(stack, body);
        return Response.json({});
      case "compose.deploy":
        queued.push(stack.env);
        return Response.json({});
      default: throw new Error(`Unexpected request ${path}`);
    }
  });
  vi.stubGlobal("fetch", request);
  return { writes, queued, request, stack };
}

const template = CURATED_TEMPLATES.find((item) => item.id === "inbound-document-pipeline")!;

describe("curated stack deployment", () => {
  it("creates a raw Compose service, saves secrets separately and only then queues a deployment", async () => {
    const { writes, queued, request } = mockDokploy();
    const result = await quickDeployCuratedTemplateAction(template.id, "chosen");
    expect(result).toEqual({ ok: true, id: "new-stack" });
    expect(writes).toEqual([
      { path: "compose.create", body: { name: template.name, environmentId: "chosen" } },
      { path: "compose.update", body: {
        composeId: "new-stack", sourceType: "raw", composeFile: template.composeFile, isolatedDeployment: false,
        description: template.setupChecklist.map((step, i) => `${i + 1}. ${step}`).join("\n"),
      } },
      { path: "compose.saveEnvironment", body: { composeId: "new-stack", env: expect.any(String) } },
      { path: "compose.deploy", body: { composeId: "new-stack" } },
    ]);
    expect(queued).toEqual([writes[2].body.env]);
    const { variables } = parseEnvironment(queued[0]);
    expect(variables.size).toBe(template.envSpec.length);
    expect(variables.get("PAPERLESS_ADMIN_PASSWORD")).toMatch(/^[A-Za-z0-9]{24}$/);
    for (const [, init] of request.mock.calls) {
      const headers = new Headers(init.headers);
      expect(headers.get("Cookie")).toBe("current-user");
      expect(headers.get("Origin")).toBeTruthy();
      if (init.body) expect(init.redirect).toBe("error");
    }

    await quickDeployCuratedTemplateAction(template.id, "chosen");
    const next = parseEnvironment(queued[1]).variables;
    for (const field of template.envSpec.filter((item) => item.generator)) {
      expect(next.get(field.key)).not.toEqual(variables.get(field.key));
    }
  });

  it("resolves a new workspace through the shared default project flow", async () => {
    const { writes } = mockDokploy(undefined, []);
    expect(await quickDeployCuratedTemplateAction(template.id)).toEqual({ ok: true, id: "new-stack" });
    expect(writes.slice(0, 2)).toEqual([
      { path: "project.create", body: { name: "My Project" } },
      { path: "compose.create", body: { name: template.name, environmentId: "default-env" } },
    ]);
  });

  it.each(["", " ", "community", "constructor", "../unknown", null, { composeFile: "services: {}" }])(
    "rejects invalid IDs without creating a project or forwarding the payload (%j)", async (id) => {
      const { request } = mockDokploy();
      expect(await quickDeployCuratedTemplateAction(id as string)).toEqual({ ok: false, error: "Unknown Switchyard template." });
      expect(request).not.toHaveBeenCalled();
    },
  );

  it.each(["viewer", "member", "unknown", null, ["admin"]])("rejects read-only or malformed roles (%j)", async (role) => {
    const { writes } = mockDokploy(undefined, ["chosen"], role);
    expect(await quickDeployCuratedTemplateAction(template.id, "chosen")).toMatchObject({ ok: false });
    expect(writes).toEqual([]);
  });

  it("never creates or deploys into an unknown or ambiguous environment", async () => {
    const several = mockDokploy();
    expect(await quickDeployCuratedTemplateAction(template.id)).toMatchObject({ ok: false });
    expect(several.writes).toEqual([]);
    for (const envs of [[], ["other"], ["chosen", "chosen"]]) {
      const { writes } = mockDokploy(undefined, envs);
      expect(await quickDeployCuratedTemplateAction(template.id, "chosen")).toMatchObject({ ok: false });
      expect(await createComposeAction("Blank", "chosen")).toMatchObject({ ok: false });
      expect(await quickDeployTemplateAction("community", "chosen")).toMatchObject({ ok: false });
      expect(writes).toEqual([]);
    }
  });

  it("honors both session expiry and permission denials", async () => {
    const { request } = mockDokploy();
    openSession.mockReturnValueOnce(null);
    expect(await quickDeployCuratedTemplateAction(template.id, "chosen")).toMatchObject({ ok: false, code: "unauthenticated" });
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValueOnce(Response.json({ code: "FORBIDDEN" }, { status: 401 }));
    expect(await quickDeployCuratedTemplateAction(template.id, "chosen")).toMatchObject({
      ok: false, error: expect.stringContaining("permissions"),
    });
    expect(request).toHaveBeenCalledOnce();
  });

  it.each([{ composeId: "" }, { composeId: { token: "redact-me" } }, { composeId: "constructor" },
    { environmentId: "other" }])("stops before configuring a malformed or misplaced stack %j", async (record) => {
    const { stack, writes } = mockDokploy();
    Object.assign(stack, record);
    const result = await quickDeployCuratedTemplateAction(template.id, "chosen");
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("redact-me");
    expect((await quickDeployTemplateAction("community", "chosen")).ok).toBe(false);
    expect(writes.map(({ path }) => path)).toEqual(["compose.create", "compose.deployTemplate"]);
  });

  it.each(["compose.create", "compose.update", "compose.saveEnvironment", "compose.deploy"])(
    "stops at %s without returning echoed credentials", async (path) => {
      const { writes, queued } = mockDokploy(path);
      const result = await quickDeployCuratedTemplateAction(template.id, "chosen");
      expect(result).toMatchObject({ ok: false, error: expect.any(String) });
      expect(writes.at(-1)?.path).toBe(path);
      expect(queued).toEqual([]);
      const env = writes.find((write) => write.path === "compose.saveEnvironment")?.body.env;
      if (env) {
        const values = parseEnvironment(env).variables;
        for (const spec of template.envSpec.filter((item) => item.generator)) {
          expect(JSON.stringify(result)).not.toContain(values.get(spec.key));
        }
      }
    },
  );
});

it("preserves the blank Compose starter and Dokploy's community catalog and deploy endpoints", async () => {
  const { writes } = mockDokploy();
  expect(await createComposeAction("Blank", "existing")).toEqual({ ok: true, id: "new-stack" });
  expect(writes[1].body).toEqual({ composeId: "new-stack", sourceType: "raw", composeFile: STARTER_COMPOSE });
  expect(await listTemplatesAction()).toMatchObject({
    ok: true, templates: [{ id: "community", logo: "https://templates.dokploy.com/blueprints/community/example.svg" }],
  });
  expect(await quickDeployTemplateAction("community", "existing")).toEqual({ ok: true, id: "new-stack" });
  expect(writes.slice(2)).toEqual([
    { path: "compose.deployTemplate", body: { id: "community", environmentId: "existing" } },
    { path: "compose.update", body: { composeId: "new-stack", isolatedDeployment: false } },
    { path: "compose.deploy", body: { composeId: "new-stack" } },
  ]);
});
