import { beforeEach, describe, expect, it, vi } from "vitest";
import { ENGINES, ENGINE_META } from "../../engines";
import { addStamp, addTools } from "./add";
import type { ToolContext } from "./contract";

const api = vi.hoisted(() => ({
  applicationAction: vi.fn(), composeAction: vi.fn(), createApplication: vi.fn(), createComposeDomain: vi.fn(),
  createDatabase: vi.fn(), createDomain: vi.fn(), databaseAction: vi.fn(), deployTemplate: vi.fn(),
  ensureAutoDomain: vi.fn(), generateHostFor: vi.fn(), listTemplates: vi.fn(), patchServiceEnvironment: vi.fn(),
  request: vi.fn(), requireServiceOwnership: vi.fn(), setAppDockerSource: vi.fn(), setAppGitSource: vi.fn(),
}));
const probes = vi.hoisted(() => ({ branch: vi.fn(), detect: vi.fn(), ports: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("../../dokploy", () => api);
vi.mock("../../docker", () => ({ readImageExposedPorts: probes.ports }));
vi.mock("../../dockerfile-detection", () => ({ resolveDefaultGitBranch: probes.branch }));
vi.mock("../../builder-auto", () => ({ autoDetectAppBuilder: probes.detect }));

const scope = { projectId: "project-a", environmentId: "env-a" };
const host = { host: "web.localhost", https: false, certificateType: "none" };
const file = "services:\n  web:\n    image: nginx:alpine\n  worker:\n    image: redis:7\n";
const stack = { name: "demo", file, service: "web", port: 80 };
const template = { name: "Dashboard", id: "dashboard-app", version: "1.0" };
let detail: Record<string, unknown>;

function context(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    ...scope, environment: vi.fn(() => scope.environmentId), actorId: "alice", role: "editor",
    projectName: "My project", organizationId: "org", driverId: "builtin", sessionId: "chat", callId: "call",
    signal: new AbortController().signal, redact: (s) => s, fields: {}, service: vi.fn(), requestStatus: vi.fn(),
    snapshot: {
      scope, services: [{ name: "Existing", appName: "existing-ab", serviceId: "old", environmentId: "env-a" }],
    } as ToolContext["snapshot"], ...overrides,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  detail = {};
  api.request.mockImplementation(async (path: string) => {
    if (path === "compose.create") return { composeId: "created", ...scope };
    if (path === "compose.update") return;
    const match = /^(\w+)\.one\?\1Id=created$/.exec(path);
    if (!match) throw new Error("Unexpected RPC.");
    return { ...scope, [match[1] + "Id"]: "created", ...detail };
  });
  api.createApplication.mockResolvedValue("created");
  api.createDatabase.mockResolvedValue("created");
  api.ensureAutoDomain.mockResolvedValue({ host: "app.example.org", port: 80 });
  api.generateHostFor.mockResolvedValue(host);
  api.listTemplates.mockResolvedValue([template]);
  api.deployTemplate.mockResolvedValue("created");
  probes.branch.mockResolvedValue({ status: "resolved", branch: "trunk" });
  probes.detect.mockResolvedValue(8080);
  probes.ports.mockResolvedValue(["8888/tcp"]);
});

describe("application creation", () => {
  it("derives a name, merges assignments and publishes an image only in the current environment", async () => {
    const ctx = context();
    const result = await addTools.add_app({
      source: "registry.test:443/org/demo:1.2", port: 9000, variables: { MODE: "a # b" }, project: "my PROJECT",
    }, ctx);
    expect(ctx.environment).toHaveBeenCalledWith();
    expect(api.createApplication).toHaveBeenCalledWith("demo", "env-a");
    expect(api.requireServiceOwnership).toHaveBeenCalledWith("application", "created", scope);
    expect(api.setAppDockerSource).toHaveBeenCalledWith("created", "registry.test:443/org/demo:1.2");
    expect(api.patchServiceEnvironment).toHaveBeenCalledWith("application", "created", scope, true, expect.any(Function));
    expect(api.patchServiceEnvironment.mock.calls[0][4]("OTHER=keep\n")).toEqual({ env: "OTHER=keep\nMODE='a # b'\n" });
    expect(api.ensureAutoDomain).toHaveBeenCalledWith("created", 9000, undefined);
    expect(api.applicationAction).toHaveBeenCalledWith("created", "deploy");
    expect(result.text).toContain("app.example.org");
    expect(result.text).toContain("Deployment requested");
    expect(result.text).not.toContain("a # b");
  });

  it("does not mint any domain for a private application", async () => {
    await addTools.add_app({ source: "nginx:alpine", private: true }, context());
    expect(api.ensureAutoDomain).not.toHaveBeenCalled();
    expect(api.generateHostFor).not.toHaveBeenCalled();
    expect(api.applicationAction).toHaveBeenCalledOnce();
  });

  it("preserves a user-supplied PORT even if it matches the generated default", async () => {
    await addTools.add_app({ source: "https://github.com/example/web", variables: { PORT: "3000" } }, context());
    const patch = api.patchServiceEnvironment.mock.calls[0][4];
    const saved = patch("PORT=3000 # Switchyard-provided PORT (managed:3000)\n").env;
    expect(saved.trim()).toBe("PORT=3000");
  });

  it("resolves the default Git branch and routes the detected Dockerfile port", async () => {
    const source = "https://github.com/example/web.git";
    await addTools.add_app({ source }, context());
    expect(api.createApplication).toHaveBeenCalledWith("web", "env-a");
    expect(api.setAppGitSource).toHaveBeenCalledWith("created", source, "trunk", "/");
    expect(probes.detect).toHaveBeenCalledWith("created", true, { deadline: probes.branch.mock.calls[0][2] });
    expect(api.ensureAutoDomain).toHaveBeenCalledWith("created", undefined, 8080);
    expect(api.applicationAction).toHaveBeenCalledOnce();
  });

  it("uses desktop ingress and the image listener when automatic public URLs are unavailable", async () => {
    api.ensureAutoDomain.mockResolvedValue(null);
    await addTools.add_app({ source: "example/hello" }, context());
    expect(probes.ports).toHaveBeenCalledWith("example/hello");
    expect(api.createDomain).toHaveBeenCalledWith("created", { ...host, port: 8888 });
    expect(api.applicationAction).toHaveBeenCalledOnce();
  });

  it.each([
    { source: "https://user:canary@github.com/a/b" }, { source: "git@host:repo.git" },
    { source: "bad image" }, { source: "nginx", name: "existing" },
    { source: "nginx", port: 0 }, { source: "nginx", port: 65536 }, { source: "nginx", port: "80" },
    { source: "nginx", variables: { "KEY\nMORE": "bad" } }, { source: "nginx", variables: { KEY: 1 } },
    { source: "nginx", variables: { DATABASE_PASSWORD: "canary" } },
  ])("rejects invalid or conflicting application arguments before creation (%#)", async (input) => {
    await expect(addTools.add_app(input, context())).rejects.toMatchObject({ status: 400 });
    expect(api.createApplication).not.toHaveBeenCalled();
    expect(probes.branch).not.toHaveBeenCalled();
  });
});

describe("database and Compose creation", () => {
  it.each(ENGINES)("creates %s with a fresh password and the default engine version", async (kind) => {
    const result = await addTools.add_database({ name: "data", kind, project: "project-a" }, context());
    const { image, versions } = ENGINE_META[kind];
    const [config] = api.createDatabase.mock.calls[0];
    expect(config).toMatchObject({
      name: "data", environmentId: "env-a", engine: kind, dockerImage: `${image}:${versions[0]}`,
      databasePassword: expect.stringMatching(/^[A-Za-z0-9]{28}$/),
    });
    expect(api.requireServiceOwnership).toHaveBeenCalledWith(kind, "created", scope);
    expect(api.databaseAction).toHaveBeenCalledWith(kind, "created", "deploy");
    expect(result.text).not.toContain(config.databasePassword);
  });

  it("edits only a verified new stack and binds a domain to its selected service", async () => {
    const result = await addTools.add_stack({ ...stack, variables: { MODE: "dev" } }, context());
    expect(api.request).toHaveBeenCalledWith("compose.create", { method: "POST", body: { name: "demo", environmentId: "env-a" } });
    expect(api.requireServiceOwnership).toHaveBeenCalledWith("compose", "created", scope);
    expect(api.request).toHaveBeenCalledWith("compose.update", {
      method: "POST", body: { sourceType: "raw", composeFile: file, composeId: "created", isolatedDeployment: false },
    });
    expect(api.patchServiceEnvironment).toHaveBeenCalledWith("compose", "created", scope, true, expect.any(Function));
    expect(api.createComposeDomain).toHaveBeenCalledWith("created", "web", host.host, 80, { https: false, certificateType: "none" });
    expect(api.composeAction).toHaveBeenCalledWith("created", "deploy");
    expect(result.text).toContain(host.host);
  });

  it.each([
    { ...stack, file: "services: [canary" }, { ...stack, file: "services: {}" },
    { ...stack, file: "services: {web: null}" }, { ...stack, service: "absent" },
    { ...stack, service: "toString" }, { ...stack, port: undefined }, { ...stack, service: undefined },
    { ...stack, port: 1.5 },
  ])("rejects invalid Compose or missing route details before creation (%#)", async (input) => {
    await expect(addTools.add_stack(input, context())).rejects.toMatchObject({ status: 400 });
    expect(api.request).not.toHaveBeenCalled();
  });

  it("resolves an exact catalogue ID and binds provisioning to the reviewed project", async () => {
    const input = { id: "DASHBOARD-APP" };
    const expectedStamp = await addStamp("add_from_catalogue", input, context());
    const result = await addTools.add_from_catalogue(input, context({ expectedStamp }));
    expect(api.deployTemplate).toHaveBeenCalledWith("dashboard-app", "env-a", "project-a");
    expect(api.composeAction).toHaveBeenCalledWith("created", "deploy");
    expect(result.text).toContain("Dashboard");
  });

  it("prevents a newer catalog release from using a prior approval", async () => {
    const input = { id: "Dashboard" };
    const expectedStamp = await addStamp("add_from_catalogue", input, context());
    api.listTemplates.mockResolvedValue([{ ...template, version: "2.0" }]);
    await expect(addTools.add_from_catalogue(input, context({ expectedStamp }))).rejects.toMatchObject({ status: 409 });
    expect(api.deployTemplate).not.toHaveBeenCalled();
  });

  it("invalidates a stamp if the selected environment changes before creation", async () => {
    const original = await addStamp("add_stack", stack, context());
    const other = context({ environment: () => "env-b", environmentId: "env-b", expectedStamp: original });
    other.snapshot.scope = { ...scope, environmentId: "env-b" };
    await expect(addTools.add_stack(stack, other)).rejects.toMatchObject({ status: 409 });
    expect(api.request).not.toHaveBeenCalled();
  });

  it("rejects ambiguous catalogue names and partial matches", async () => {
    api.listTemplates.mockResolvedValue([template, { ...template, id: "other" }]);
    for (const id of ["dashboard", "dash"]) {
      await expect(addTools.add_from_catalogue({ id }, context())).rejects.toMatchObject({ status: 400 });
    }
    expect(api.deployTemplate).not.toHaveBeenCalled();
  });

  it("keeps catalogue transport diagnostics out of review and tool output", async () => {
    api.listTemplates.mockRejectedValue(new Error("canary"));
    const input = { id: template.id };
    for (const result of [() => addStamp("add_from_catalogue", input, context()), () => addTools.add_from_catalogue(input, context())]) {
      await expect(result()).rejects.toMatchObject({ status: 409, message: expect.not.stringContaining("canary") });
    }
    expect(api.deployTemplate).not.toHaveBeenCalled();
  });
});

describe("scope, failure and cancellation", () => {
  it("never writes for an unavailable identity, role, project, or environment", async () => {
    for (const ctx of [context({ actorId: "" }), context({ role: "viewer" }), context({ environment: () => "env-b" })]) {
      await expect(addTools.add_stack(stack, ctx)).rejects.toMatchObject({ status: 403 });
    }
    await expect(addTools.add_stack({ ...stack, project: "project-b" }, context())).rejects.toMatchObject({ status: 403 });
    expect(api.request).not.toHaveBeenCalled();
  });

  it.each([
    { composeId: "old" }, { environmentId: "env-b" }, { projectId: "project-b" },
    { environment: { project: { organizationId: "other" } } },
  ])(
    "will not save YAML or deploy after mismatched resource readback (%#)", async (mismatch) => {
      detail = mismatch;
      await expect(addTools.add_stack(stack, context())).rejects.toMatchObject({ status: 403 });
      expect(api.request).not.toHaveBeenCalledWith("compose.update", expect.anything());
      expect(api.composeAction).not.toHaveBeenCalled();
    },
  );

  it("never repurposes a preexisting application ID returned by creation", async () => {
    api.createApplication.mockResolvedValue("old");
    await expect(addTools.add_app({ source: "nginx" }, context())).rejects.toMatchObject({ status: 403 });
    expect(api.setAppDockerSource).not.toHaveBeenCalled();
    expect(api.applicationAction).not.toHaveBeenCalled();
  });

  it("reports a failed deployment or unconfirmed response without echoing server data", async () => {
    detail = { composeStatus: "error", env: "TOKEN=canary" };
    const failed = await addTools.add_from_catalogue({ id: template.id }, context());
    expect(failed.ok).toBe(false);
    expect(failed.text).not.toContain("canary");
    api.databaseAction.mockRejectedValue(new Error("canary"));
    const result = await addTools.add_database({ name: "data", kind: "redis" }, context());
    expect(result.ok).toBe(false);
    expect(result.text).toContain("Deployment could not be confirmed");
    expect(result.text).not.toContain("canary");
    expect(api.databaseAction).toHaveBeenCalledOnce();
  });

  it("stops between source setup and deployment on cancellation", async () => {
    const controller = new AbortController();
    api.setAppDockerSource.mockImplementation(() => controller.abort());
    await expect(addTools.add_app({ source: "nginx" }, context({ signal: controller.signal })))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(api.ensureAutoDomain).not.toHaveBeenCalled();
    expect(api.applicationAction).not.toHaveBeenCalled();
  });
});
