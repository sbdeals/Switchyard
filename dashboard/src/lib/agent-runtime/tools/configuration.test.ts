import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ServiceContextNode, UnifiedContextSnapshot } from "../../context-graph/types";
import { variableValues } from "../../shared-variables";
import { forbidden } from "../errors";
import { configurationTools as tools } from "./configuration";
import type { ToolContext } from "./contract";

const api = vi.hoisted(() => ({
  applicationAction: vi.fn(), composeAction: vi.fn(), databaseAction: vi.fn(),
  requireServiceOwnership: vi.fn(), patchServiceEnvironment: vi.fn(), getServiceEnvironment: vi.fn(),
  saveEnvironment: vi.fn(), createMount: vi.fn(), readMounts: vi.fn(), request: vi.fn(),
  createDomain: vi.fn(), updateDomain: vi.fn(),
}));
const status = vi.hoisted(() => vi.fn());
vi.mock("server-only", () => ({}));
vi.mock("../../dokploy", () => api);
vi.mock("../../domain-status-network", () => ({ checkDomainStatus: status }));

const scope = { projectId: "project", environmentId: "prod" };
const app: ServiceContextNode = {
  trust: "data-only", serviceId: "web-id", name: "web", appName: "web-123", kind: "application",
  environmentId: "prod", status: "done", health: "running", domains: [], dockerImage: null, sourceType: null,
  deployments: [], envShape: [], pending: { status: "unavailable", count: null },
};
const db: ServiceContextNode = {
  ...app, serviceId: "db-id", name: "db", appName: "store-345", kind: "database", engine: "postgres",
};
const stack: ServiceContextNode = { ...app, serviceId: "stack-id", name: "stack", appName: "stack-987", kind: "compose" };

function context(services = [app, db, stack]): ToolContext {
  return {
    ...scope, projectName: "Test", actorId: "person", role: "editor", driverId: "builtin",
    sessionId: "session", callId: "call", signal: new AbortController().signal,
    fields: {}, requestStatus: () => undefined, redact: text => text, environment: () => scope.environmentId,
    snapshot: { scope, services } as UnifiedContextSnapshot,
    service: vi.fn((ref: string) => {
      const found = services.filter(s => s.serviceId === ref || s.name === ref);
      if (found.length !== 1) forbidden();
      return found[0];
    }),
  };
}

let env: string;
beforeEach(() => {
  vi.resetAllMocks();
  env = "# user comment\nKEEP=old-canary\nTEMP=yes\n";
  api.patchServiceEnvironment.mockImplementation(async (_type, _id, _scope, _apply, patch) => {
    const update = patch(env);
    if (update.env !== undefined) env = update.env;
    return update.result;
  });
  api.readMounts.mockImplementation(async () => api.createMount.mock.calls.map(([mount]) => mount));
  status.mockResolvedValue({ level: "ok" });
});

describe("configuration scope", () => {
  it("rejects read-only roles, changed scopes, wrong environments and invisible services before any I/O", async () => {
    const ctx = context();
    for (const candidate of [
      { ...ctx, role: "viewer" as const }, { ...ctx, projectId: "another-project" },
      context([{ ...app, environmentId: "another-env" }]), context([]),
    ]) {
      await expect(tools.set_variables({ app: "web", set: { LOG_LEVEL: "info" } }, candidate)).rejects.toMatchObject({ status: 403 });
    }
    expect(api.patchServiceEnvironment).not.toHaveBeenCalled();
    expect(api.applicationAction).not.toHaveBeenCalled();
  });

  it("stops before work if cancelled and before deployment if service ownership changed", async () => {
    const input = { app: "web", set: { MODE: "test" } };
    await expect(tools.set_variables(input, { ...context(), signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
    expect(api.patchServiceEnvironment).not.toHaveBeenCalled();
    api.requireServiceOwnership.mockRejectedValueOnce(new Error("backend-canary"));
    const result = await tools.set_variables(input, context());
    expect(result.ok).toBe(false);
    expect(result.text).not.toMatch(/canary/);
    expect(api.applicationAction).not.toHaveBeenCalled();
  });
});

describe("connect", () => {
  it.each([
    ["postgres", "DATABASE_URL", "DATABASE_URL"], ["mysql", "DATABASE_URL", "MYSQL_URL"],
    ["mariadb", "DATABASE_URL", "MYSQL_URL"], ["mongo", "MONGO_URL", "MONGO_URL"], ["redis", "REDIS_URL", "REDIS_URL"],
  ] as const)("uses the %s reference without requesting credentials", async (engine, key, address) => {
    const ctx = context([app, { ...db, engine }]);
    const result = await tools.connect({ app: "web", database: "db" }, ctx);
    expect(vi.mocked(ctx.service).mock.calls).toEqual([["web"], ["db"]]);
    expect(api.requireServiceOwnership).toHaveBeenCalledWith(engine, db.serviceId, scope);
    expect(api.patchServiceEnvironment).toHaveBeenCalledWith("application", app.serviceId, scope, true, expect.any(Function));
    expect(variableValues(env)[key]).toBe("${{store-345." + address + "}}");
    expect(api.request).not.toHaveBeenCalled();
    expect(api.applicationAction).toHaveBeenCalledWith(app.serviceId, "deploy");
    expect(result.text).not.toMatch(/canary|store-345/);
  });

  it("supports a custom destination on a Compose consumer", async () => {
    await tools.connect({ app: "stack-id", database: "db-id", variable: "STORE" }, context());
    expect(variableValues(env).STORE).toBe("${{store-345.DATABASE_URL}}");
    expect(api.composeAction).toHaveBeenCalledWith("stack-id", "deploy");
  });

  it("rejects a dotted variable that would shadow the database reference", async () => {
    env += "store-345.DATABASE_URL=shadow-canary\n";
    await expect(tools.connect({ app: "web", database: "db" }, context())).rejects.toThrow(/shadows/);
    expect(api.applicationAction).not.toHaveBeenCalled();
  });

  it("rejects a database from another environment and an ambiguous reference", async () => {
    const ctx = context([app, { ...db, environmentId: "dev" }]);
    ctx.environmentId = undefined;
    ctx.snapshot.scope = { projectId: scope.projectId };
    const input = { app: "web", database: "db" };
    await expect(tools.connect(input, ctx)).rejects.toThrow(/environment/);
    await expect(tools.connect(input, context([app, db, { ...stack, name: db.appName }]))).rejects.toThrow(/unique/);
    await expect(tools.connect({ app: "db", database: "web" }, context())).rejects.toThrow(/database/);
    expect(api.patchServiceEnvironment).not.toHaveBeenCalled();
  });
});

describe("variable edits", () => {
  it("preserves unrelated dotenv text, removes duplicate keys and skips no-op deployment", async () => {
    env += "TEMP=no\n";
    const result = await tools.set_variables({ app: "web", set: { MODE: "prod" }, remove: ["TEMP"] }, context());
    expect(env).toBe("# user comment\nKEEP=old-canary\nMODE=prod\n");
    expect(result.text).not.toMatch(/canary|prod/);
    await tools.set_variables({ app: "web", set: { MODE: "prod" } }, context());
    expect(api.applicationAction).toHaveBeenCalledTimes(1);
  });

  it("merges concurrent edits to a database and only deploys that database", async () => {
    api.getServiceEnvironment.mockResolvedValueOnce(env).mockResolvedValueOnce(env + "LATER=external\n");
    await tools.set_variables({ app: "db", set: { LOG_LEVEL: "info" } }, context());
    expect(api.saveEnvironment).toHaveBeenCalledWith("postgres", "db-id", expect.stringContaining("LATER=external"));
    expect(api.databaseAction).toHaveBeenCalledWith("postgres", "db-id", "deploy");
  });

  it("does not overwrite a competing edit to the same database variable", async () => {
    api.getServiceEnvironment.mockResolvedValueOnce(env).mockResolvedValueOnce(env + "KEEP=other-canary\n");
    const result = await tools.set_variables({ app: "db", set: { KEEP: "new" } }, context());
    expect(result.ok).toBe(false);
    expect(result.text).not.toContain("canary");
    expect(api.saveEnvironment).not.toHaveBeenCalled();
    expect(api.databaseAction).not.toHaveBeenCalled();
  });

  it("keeps secret references symbolic and transfers an explicitly edited PORT to the user", async () => {
    env += "PORT=3000 # Switchyard-provided PORT (managed:3000)\n";
    const set = { API_KEY: "${{environment.API_KEY}}", PORT: "4000" };
    await tools.set_variables({ app: "web", set }, context());
    expect(variableValues(env)).toMatchObject(set);
    expect(env).not.toContain("managed:3000");
  });

  it.each([
    {}, { set: { "A B": "v" } }, { set: { TOKEN: "inline-canary" } },
    { set: { URL: "https://user:canary@example.test" } }, { set: { A: "line\nOTHER=change" } },
    { set: { MODE: "x" }, remove: ["MODE"] }, { remove: ["MISSING"] },
  ])("rejects unsafe, empty and conflicting edits", async input => {
    const original = env;
    await expect(tools.set_variables({ app: "web", ...input }, context())).rejects.toMatchObject({ status: 400 });
    expect(env).toBe(original);
    expect(api.applicationAction).not.toHaveBeenCalled();
  });

  const prompt = { app: "web", name: "API_KEY", why: "Authenticate to the API." };
  const privateValue = "private-canary # literal";
  it("consumes the named private field without returning it, even on a leaking upstream error", async () => {
    const ctx = { ...context(), fields: { API_KEY: privateValue } };
    const result = await tools.ask_for_secret(prompt, ctx);
    expect(variableValues(env).API_KEY).toBe(privateValue);
    expect(JSON.stringify({ result, prompt })).not.toContain("canary");
    api.patchServiceEnvironment.mockRejectedValueOnce(new Error(env));
    const saveError = await tools.ask_for_secret(prompt, ctx);
    expect(saveError.ok).toBe(false);
    expect(saveError.text).not.toContain("canary");
    api.applicationAction.mockRejectedValueOnce(new Error(env));
    const deploymentError = await tools.ask_for_secret(prompt, ctx);
    expect(deploymentError.ok).toBe(false);
    expect(deploymentError.text).not.toContain("canary");
  });

  it("restores pasted PEM line breaks without leaking an extra assignment", async () => {
    const value = "-----BEGIN PRIVATE KEY-----abcdef==-----END PRIVATE KEY-----";
    await tools.ask_for_secret(prompt, { ...context(), fields: { API_KEY: value } });
    expect(variableValues(env).API_KEY).toBe("-----BEGIN PRIVATE KEY-----\nabcdef==\n-----END PRIVATE KEY-----");
    expect(Object.keys(variableValues(env))).toEqual(["KEEP", "TEMP", "API_KEY"]);
  });

  it("refuses inline values, missing fields and template syntax in a private value", async () => {
    await expect(tools.ask_for_secret({ ...prompt, value: privateValue }, { ...context(), fields: { API_KEY: privateValue } }))
      .rejects.toThrow(/privately/);
    await expect(tools.ask_for_secret(prompt, context())).rejects.toThrow(/private field/);
    await expect(tools.ask_for_secret(prompt, { ...context(), fields: { API_KEY: "${{OTHER}}" } })).rejects.toThrow(/private field/);
    expect(api.patchServiceEnvironment).not.toHaveBeenCalled();
  });
});

describe("make_public", () => {
  const input = { app: "web", domain: "https://Shop.Example.com/" };
  const detail = { ...scope, applicationId: app.serviceId, domains: [], env: "PORT=8080\nKEY=canary" };
  const domain = { domainId: "domain-id", host: "shop.example.com", https: true, port: 8080 };
  it("requests HTTPS and checks only the route read back on the approved application", async () => {
    api.request.mockResolvedValueOnce(detail).mockResolvedValueOnce({ ...detail, domains: [domain] });
    const result = await tools.make_public(input, context());
    expect(api.createDomain).toHaveBeenCalledWith(app.serviceId, {
      host: domain.host, https: true, port: 8080, certificateType: "letsencrypt",
    });
    expect(status).toHaveBeenCalledWith(expect.objectContaining({ serviceId: app.serviceId, domainId: domain.domainId, host: domain.host }));
    expect(result.text).toContain("HTTPS");
    expect(result.text).not.toContain("canary");
  });
  it("binds a port update to the previous port and avoids probing after a failed readback", async () => {
    api.request.mockResolvedValue({ ...detail, domains: [domain] });
    const result = await tools.make_public({ ...input, port: 3000 }, context());
    expect(api.updateDomain).toHaveBeenCalledWith(domain.domainId, { applicationId: app.serviceId, expectedPort: 8080, port: 3000 });
    expect(result.ok).toBe(false);
    expect(status).not.toHaveBeenCalled();
  });
  it("keeps local domains on HTTP and reports an unresolved host without exposing diagnostics", async () => {
    const local = { ...domain, host: "shop.localhost", https: false };
    api.request.mockResolvedValueOnce(detail).mockResolvedValueOnce({ ...detail, domains: [local] });
    status.mockResolvedValue({ level: "warning", reasons: ["private-canary"] });
    const result = await tools.make_public({ app: "web", domain: local.host }, context());
    expect(api.createDomain).toHaveBeenCalledWith(app.serviceId, {
      host: local.host, https: false, port: 8080, certificateType: "none",
    });
    expect(result.text).toMatch(/Check DNS/);
    expect(result.text).not.toContain("canary");
  });
  it("rejects invalid ports, occupied hosts, disabled domains and contradictory ownership", async () => {
    await expect(tools.make_public({ ...input, port: 65536 }, context())).rejects.toThrow(/port/);
    await expect(tools.make_public(input, context([app, { ...stack, domains: [domain.host] }]))).rejects.toThrow(/already/);
    api.request.mockResolvedValueOnce({ ...detail, domains: [{ ...domain, enabled: false }] })
      .mockResolvedValueOnce({ ...detail, domains: [{ ...domain, applicationId: "another-id" }] });
    await expect(tools.make_public(input, context())).rejects.toThrow(/Networking/);
    await expect(tools.make_public(input, context())).rejects.toMatchObject({ status: 403 });
    expect(api.createDomain).not.toHaveBeenCalled();
    expect(api.updateDomain).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
  });
});

describe("add_storage", () => {
  it("uses fresh, distinct named volumes and leaves existing container files in place", async () => {
    const result = await tools.add_storage({ app: "web", path: "/app/data /cache,/cache" }, context());
    const created = api.createMount.mock.calls.map(([mount]) => mount);
    expect(created.map(m => m.mountPath)).toEqual(["/app/data", "/cache"]);
    expect(created[0]).toEqual({
      serviceType: "application", serviceId: app.serviceId, type: "volume",
      volumeName: expect.stringMatching(/^switchyard-[\da-f-]+$/), mountPath: "/app/data",
    });
    expect(created[0].volumeName).not.toEqual(created[1].volumeName);
    expect(api.applicationAction).not.toHaveBeenCalled();
    expect(result.text).toMatch(/Back up/);
  });
  it("deploys a newly configured service with the mount", async () => {
    await tools.add_storage({ app: "web", path: "/data" }, context([{ ...app, health: "not-running", status: "idle" }]));
    expect(api.createMount).toHaveBeenCalledOnce();
    expect(api.applicationAction).toHaveBeenCalledWith(app.serviceId, "deploy");
  });
  it("reports partial saves without redeploying or exposing backend errors", async () => {
    const ctx = context([{ ...app, health: "not-running", status: "idle" }]);
    api.createMount.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("upstream-canary"));
    const result = await tools.add_storage({ app: "web", path: "/data /logs" }, ctx);
    expect(result.ok).toBe(false);
    expect(result.text).toContain("Some mounts");
    expect(result.text).not.toContain("canary");
    expect(api.applicationAction).not.toHaveBeenCalled();
  });
  it("stops if the mount is missing from the saved settings", async () => {
    api.readMounts.mockResolvedValue([]);
    const ctx = context([{ ...app, health: "not-running", status: "idle" }]);
    const result = await tools.add_storage({ app: "web", path: "/data" }, ctx);
    expect(result.ok).toBe(false);
    expect(api.applicationAction).not.toHaveBeenCalled();
  });
  it("rejects unsafe paths and checks the whole batch for overlapping mounts before writing", async () => {
    api.readMounts.mockResolvedValue([{ mountId: "m", mountPath: "/app//data" }]);
    for (const path of ["/", "/etc/passwd", "/tmp/../data", "/data /data/logs", "/cache /app/data", "/app"]) {
      await expect(tools.add_storage({ app: "web", path }, context())).rejects.toMatchObject({ status: 400 });
    }
    await expect(tools.add_storage({ app: "stack", path: "/data" }, context())).rejects.toThrow(/Compose/);
    expect(api.createMount).not.toHaveBeenCalled();
  });
});
