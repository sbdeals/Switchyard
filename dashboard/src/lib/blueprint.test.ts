import { load } from "js-yaml";
import { describe, expect, it, vi } from "vitest";
import { applyBlueprint, BlueprintError, defaultEnvironmentId, planBlueprint, prepareBlueprint } from "./blueprint";
import { prepareApply } from "./blueprint/apply";
import { readReferenceEnvironment } from "./reference-environment";
import { parseServiceDescription } from "./service-notes";
import { variableValues } from "./shared-variables";

const source = { type: "docker", image: "nginx:alpine" };
const front = { id: "web", name: "Frontend", source, port: 8080 };
const pg = { id: "db", kind: "postgres", name: "Postgres" };
const base = { version: 1, name: "Company", description: "Internal tools", services: [front] };
const template = {
  ...base,
  inputs: [
    { key: "TOKEN", label: "Token", type: "secret", required: true },
    { key: "ENDPOINT", label: "Endpoint", type: "url", required: true },
    { key: "DOMAIN", label: "Domain", type: "domain", default: "switch.example.com" },
    { key: "ACTIVE", label: "Active", type: "boolean", default: false },
    { key: "COUNT", label: "Records", type: "number", default: 0 },
  ],
  databases: [pg, { kind: "redis", name: "Redis", id: "cache" }],
  services: [
    {
      ...front, domains: [{ host: "${{input.DOMAIN}}" }], healthCheck: { path: "/health" },
      volumes: [{ name: "files", mountPath: "/data" }],
      env: {
        URL: "${{local-ai.BASE_URL}}/chat", API: "${{api.BASE_URL}}", SESSION: "${{api.HMAC}}",
        AUTH: "Bearer ${{input.TOKEN}}", ENABLED: "${{input.ACTIVE}}", COUNT: "${{input.COUNT}}",
      },
    },
    {
      id: "api", name: "Backend", source: { type: "github", repo: "company/website" }, port: 3000,
      env: { DATABASE_URL: "${{db.DATABASE_URL}}", HMAC: "${{secret:128}}", NONCE: "${{secret:16}}" },
    },
    { id: "local-ai", name: "AI", source: { ...source }, env: { BASE_URL: "${{input.ENDPOINT}}" } },
  ],
  connections: [{ from: "cache", to: "api", envVar: "QUEUE" }],
};
const inputs = { TOKEN: "secret SENSITIVE # value", ENDPOINT: "http://mac.local:11434" };

describe("Blueprint v1", () => {
  it("round trips JSON and YAML with stable ordering and positions", async () => {
    const preview = await prepareBlueprint({ blueprint: template });
    expect(preview.plan).toEqual(planBlueprint(JSON.stringify(template)));
    expect(preview.plan).toEqual(planBlueprint(preview.yaml));
    expect(preview.plan.missingInputs).toEqual(["TOKEN", "ENDPOINT"]);
    expect(preview.plan.readyToDeploy).toBe(false);
    const { plan } = await prepareBlueprint({ blueprint: preview.yaml, inputs });
    expect(plan.readyToDeploy).toBe(true);
    expect(plan.resources.map((r) => r.id)).toEqual(["db", "cache", "local-ai", "api", "web"]);
    expect(plan.connections).toContainEqual(expect.objectContaining({ from: "api", to: "web" }));
    for (const wire of plan.connections) expect(plan.positions[wire.to].x).toBeGreaterThan(plan.positions[wire.from].x);
    expect(new Set(Object.values(plan.positions).map((p) => JSON.stringify(p))).size).toBe(5);
    expect(plan.steps.slice(0, 5).map((s) => s.action)).toEqual(Array(5).fill("create"));
    expect(plan.steps.slice(-2).map((s) => s.action)).toEqual(["domain", "layout"]);
    expect(plan.resources.at(-1)).toMatchObject({
      domains: [{ host: "switch.example.com", port: 8080, path: "/", https: true }],
      healthCheck: { path: "/health", port: 8080, intervalSeconds: 30 },
    });
  });

  it("lists masked secrets without generating values, keeps falsy defaults and interpolates inputs", () => {
    const plan = planBlueprint(template, inputs);
    expect(JSON.stringify(plan)).not.toContain("SENSITIVE");
    expect(plan.generatedSecrets.map(({ preview }) => preview)).toEqual([
      "<generated-secret:32>", "<generated-secret:32>", "<generated-secret:128>", "<generated-secret:16>",
    ]);
    expect(plan.resources[2].env).toContainEqual({ key: "BASE_URL", value: inputs.ENDPOINT, secret: false });
    expect(plan.resources[3].env).toContainEqual({ key: "QUEUE", value: "${{cache.REDIS_URL}}", secret: true });
    expect(plan.resources[4].env).toEqual(expect.arrayContaining([
      { key: "SESSION", value: "${{api.HMAC}}", secret: true },
      { key: "AUTH", value: "<secret>", secret: true }, { key: "ENABLED", value: "false", secret: false },
      { key: "COUNT", value: "0", secret: false },
    ]));
  });

  it.each([
    { env: { DOKPLOY_API_KEY: "SENSITIVE" } },
    { env: { DB_PASS: "SENSITIVE" } },
    { env: { ENDPOINT: "https://example.test?api_key=SENSITIVE" } },
    { env: { ENDPOINT: "https://example.test/${{secret:16}}?token=SENSITIVE" } },
    { env: { DATABASE_URL: "postgres://app:SENSITIVE@host/${{secret:16}}" } },
    { env: { DOKPLOY_API_KEY: "SENSITIVE-${{secret:16}}" } },
    { env: { TOKEN: "${{input.X}}" }, inputs: [{ key: "X", label: "X", type: "string", default: "SENSITIVE" }] },
    { env: {}, inputs: [{ key: "OPENAI_API_KEY", label: "Key", type: "string", default: "SENSITIVE" }] },
  ])("does not return literal credentials via exported JSON or YAML (#$#)", async ({ env, inputs }) => {
    const blueprint = { ...base, inputs, services: [{ ...front, env }] };
    await expect(prepareBlueprint({ blueprint })).rejects.toThrow(/credential|secret/i);
  });

  it("masks credential inputs and signed URLs even under ordinary variable names", async () => {
    const blueprint = {
      ...base,
      inputs: [{ key: "DB_PASS", label: "Password", type: "string" }, { key: "URL", label: "URL", type: "url" }],
      services: [{ ...front, env: { ACCESS: "${{input.DB_PASS}}", TARGET: "${{input.URL}}" } }],
    };
    const preview = await prepareBlueprint({
      blueprint, inputs: { DB_PASS: "SENSITIVE", URL: "https://example.test?api_key=SENSITIVE" },
    });
    expect(JSON.stringify(preview)).not.toContain("SENSITIVE");
    expect(preview.plan.resources[0].env.every((entry) => entry.secret && entry.value === "<secret>")).toBe(true);
  });

  it.each([
    ["missing version", { ...base, version: undefined }, "version"],
    ["invalid syntax", "version: [", "$"],
    ["duplicate YAML keys", "version: 1\nversion: 1", "$"],
    ["cyclic YAML aliases", "x: &a [*a]", "$"],
    ["unsupported properties", { ...base, x: 1 }, "$"],
    ["missing resources", { ...base, services: [] }, "$"],
    ["duplicate IDs", { ...base, databases: [{ ...pg, id: "web" }] }, "services.0.id"],
    ["invalid engine", { ...base, databases: [{ ...pg, kind: "SENSITIVE" }] }, "databases.0.kind"],
    ["invalid wire", { ...base, connections: [{ from: "web", to: "unknown" }] }, "connections.0"],
    ["duplicate input", { ...base, inputs: [template.inputs[0], { ...template.inputs[0] }] }, "inputs.1.key"],
    ["secret default", { ...base, inputs: [{ ...template.inputs[0], default: "SENSITIVE" }] }, "inputs.0.default"],
    ["out of range port", { ...base, services: [{ ...front, port: 65536 }] }, "services.0.port"],
    ["health path injection", { ...base, services: [{ ...front, healthCheck: { path: "/x' | something" } }] }, "services.0.healthCheck.path"],
    ["unsupported mount", { ...base, services: [{ ...front, volumes: [{ name: "v", mountPath: "/../a" }] }] }, "services.0.volumes.0.mountPath"],
    ["invalid source", { ...base, services: [{ ...front, source: { type: "compose", yaml: "x: SENSITIVE" } }] }, "services.0.source.yaml"],
  ] as const)("rejects %s with a value-free path and message", (_name, blueprint, path) => {
    expect.assertions(3);
    try { planBlueprint(blueprint); }
    catch (error) {
      expect(error).toBeInstanceOf(BlueprintError);
      expect((error as BlueprintError).errors[0]).toEqual({ path, message: expect.any(String) });
      expect(JSON.stringify(error)).not.toContain("SENSITIVE");
    }
  });

  it.each(["${{secret:15}}", "${{secret:129}}", "${{secret:32x}}", "${{secret:32}", "${{input.BAD}}", "${{missing.URL}}",
    "${{db.UNKNOWN}}", "${{web.HOST}}", "${{project.PASSWORD}}"])("rejects invalid references %s", (ref) => {
    expect(() => planBlueprint({ ...base, databases: [pg], services: [{ ...front, env: { X: ref } }] })).toThrow(BlueprintError);
  });

  it("detects cycles across wires and environment references", () => {
    expect(() => planBlueprint({ ...template, connections: [{ from: "web", to: "db" }] })).toThrow(/circular/i);
    expect(() => planBlueprint({
      ...base, services: [{ ...front, env: { A: "${{api.B}}" } }, { ...front, id: "api", source: { ...source }, env: { B: "${{web.A}}" } }],
    })).toThrow(/circular/i);
  });

  it("rejects conflicting connection targets", () => {
    expect(() => planBlueprint({ ...template, connections: [
      ...template.connections, { from: "db", to: "api", envVar: "QUEUE" },
    ] })).toThrow(/provider/);
  });

  it.each([
    { template: "${{input.X}}{{project.KEY}}", value: "$" },
    { template: "${{input.X}}".repeat(9), value: "x".repeat(8000) },
  ])("checks expansion before provisioning any resources", async ({ template, value }) => {
    const blueprint = { ...base, databases: [pg], inputs: [{ key: "X", label: "X", type: "secret" }],
      services: [{ ...front, env: { X: template } }] };
    const request = vi.fn();
    await expect(applyBlueprint({ blueprint, environmentId: "e", inputs: { X: value } }, request)).rejects.toThrow(/expand/);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([{ UNKNOWN: "x" }, { ENDPOINT: "ftp://example.org" }, { ENDPOINT: "http://user:pass@host" },
    { DOMAIN: "https://domain" }, { COUNT: "NaN" }, { ACTIVE: "yes" },
    { TOKEN: "x\nEXTRA=1" }, { TOKEN: "${{vault.MY_KEY}}" }])("blocks invalid deploy inputs before I/O", async (values) => {
    const request = vi.fn();
    await expect(applyBlueprint({ blueprint: template, environmentId: "prod", inputs: { ...inputs, ...values } }, request))
      .rejects.toThrow(BlueprintError);
    expect(request).not.toHaveBeenCalled();
  });

  it("retains managed refs, scoped volumes and actual URLs after apply", async () => {
    const request = vi.fn(async (path, { body }) => {
      if (path.endsWith(".create") && body.environmentId) {
        const kind = path.split(".")[0];
        return { [kind + "Id"]: body.name, appName: `${body.name.toLowerCase()}-xyz` };
      }
      return {};
    });
    const result = await applyBlueprint({ blueprint: template, inputs, environmentId: "prod", autoDeploy: true }, request);
    expect(result.ok, result.error).toBe(true);
    const body = (path: string, key?: string) => request.mock.calls.find(([p, init]) =>
      p === path && (!key || init.body.applicationId === key))![1].body;
    const dbPassword = body("postgres.create").databasePassword;
    const backend = body("application.saveEnvironment", "Backend").env;
    const env = variableValues(backend);
    expect(env.DATABASE_URL).toBe(`postgresql://admin:${dbPassword}@postgres-xyz:5432/db`);
    expect(env.QUEUE).toBe(`redis://default:${body("redis.create").databasePassword}@redis-xyz:6379/0`);
    expect(env.HMAC).toMatch(/^[a-f0-9]{256}$/);
    expect(env.NONCE).toMatch(/^[a-f0-9]{32}$/);
    expect(readReferenceEnvironment(backend)).toContain("DATABASE_URL=${{postgres-xyz.DATABASE_URL}}");
    expect(readReferenceEnvironment(backend)).toContain("PORT=3000 # Switchyard-provided PORT");
    expect(variableValues(body("application.saveEnvironment", "Frontend").env)).toMatchObject({
      URL: inputs.ENDPOINT + "/chat", AUTH: `Bearer ${inputs.TOKEN}`, SESSION: env.HMAC, API: "http://backend-xyz:3000",
    });
    expect(body("application.saveGitProvider")).toMatchObject({ customGitUrl: "https://github.com/company/website" });
    expect(body("mounts.create")).toMatchObject({ volumeName: "blueprint-Frontend-files", mountPath: "/data" });
    expect(body("application.update")).toMatchObject({ healthCheckSwarm: { Interval: 30e9 } });
    expect(body("domain.create")).toMatchObject({ host: "switch.example.com", certificateType: "letsencrypt" });
    expect(request.mock.calls.at(-1)![1].body.applicationId).toBe("Frontend");
    expect(result.positions.Frontend.x).toBeGreaterThan(result.positions.Backend.x);
    for (const secret of [dbPassword, env.NONCE, env.HMAC, "SENSITIVE"]) expect(JSON.stringify(result)).not.toContain(secret);
  });

  it.each(["mysql", "mariadb"])("uses the dedicated %s root credential for root references", async (kind) => {
    const blueprint = { ...base, databases: [{ ...pg, kind, databaseUser: "root" }],
      services: [{ ...front, env: { SQL: "${{db.MYSQL_URL}}" } }] };
    const request = vi.fn(async (path, { body }) => path.endsWith(".create")
      ? { [path.split(".")[0] + "Id"]: body.name, appName: "host-" + body.name } : {});
    const result = await applyBlueprint({ environmentId: "test", blueprint }, request);
    expect(result.ok).toBe(true);
    const plan = planBlueprint(blueprint);
    expect(plan.generatedSecrets.map((s) => s.key)).toEqual(["databasePassword", "databaseRootPassword"]);
    const { databasePassword, databaseRootPassword } = request.mock.calls[0][1].body;
    const url = variableValues(request.mock.calls.at(-1)![1].body.env).SQL;
    expect(new URL(url).password === databaseRootPassword).toBe(true);
    expect(databasePassword === databaseRootPassword).toBe(false);
    for (const key of [databasePassword, databaseRootPassword]) expect(JSON.stringify({ result, plan }).includes(key)).toBe(false);
  });

  it("previews Compose mounts and checks in the submitted file and routes to the container name", async () => {
    const service = {
      ...front, source: { type: "compose", yaml: "services:\n  server:\n    image: nginx:alpine" },
      healthCheck: { path: "/ready" }, volumes: [{ name: "site", mountPath: "/data" }],
      domains: [{ host: "www.example.org" }],
    };
    const blueprint = { ...base, services: [service] };
    const preview = planBlueprint(blueprint).resources[0];
    expect(preview.source?.type).toBe("compose");
    if (preview.source?.type !== "compose") return;
    expect(load(preview.source.yaml)).toMatchObject({
      services: { server: {
        volumes: ["blueprint-site:/data"],
        healthcheck: { test: ["CMD-SHELL", expect.stringContaining(":8080/ready")], interval: "30s" },
      } },
      volumes: { "blueprint-site": {} },
    });
    const request = vi.fn(async () => ({ composeId: "stack" }));
    const result = await applyBlueprint({ environmentId: "e", blueprint }, request);
    expect(result.ok).toBe(true);
    expect(request).toHaveBeenCalledWith("compose.update", {
      method: "POST", body: { composeId: "stack", sourceType: "raw", composeFile: preview.source.yaml },
    });
    expect(request).toHaveBeenCalledWith("domain.create", {
      method: "POST", body: expect.objectContaining({ domainType: "compose", serviceName: "server", composeId: "stack" }),
    });
    expect(request).toHaveBeenCalledTimes(3);
    const ambiguous = { ...service.source, yaml: service.source.yaml + "\n  second: {image: redis}" };
    expect(() => planBlueprint({ ...base, services: [{ ...service, source: ambiguous }] })).toThrow(/single Compose/);
  });

  it("chooses only an unambiguous environment", () => {
    const prod = { name: "production", environmentId: "p" };
    const test = { name: "staging", environmentId: "s", isDefault: true };
    expect(defaultEnvironmentId([prod, test])).toBe("s");
    expect(defaultEnvironmentId([prod, test], "p")).toBe("p");
    expect(defaultEnvironmentId([prod, test], "foreign")).toBeUndefined();
    expect(defaultEnvironmentId([prod, prod])).toBeUndefined();
    expect(defaultEnvironmentId([prod, { ...prod, isDefault: true }])).toBeUndefined();
    expect(defaultEnvironmentId([])).toBeUndefined();
  });

  it("checks the preflight project binding before submitting a create", async () => {
    const request = vi.fn();
    const env = { environmentId: "prod", projectId: "foreign" };
    const scope = { projectId: "p", projects: [{ projectId: "p", environments: [env] }] };
    await expect(applyBlueprint({ blueprint: base, environmentId: "prod", scope }, request))
      .rejects.toThrow(/does not belong/);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    { applicationId: "other-app" }, { applicationId: "new-app", projectId: "foreign" },
  ])("stops before configuring a conflicting create result (%j)", async (record) => {
    const request = vi.fn().mockResolvedValue(record);
    const other = { environmentId: "other-env", applications: [{ applicationId: "other-app" }] };
    const scope = { projectId: "p", projects: [
      { projectId: "p", environments: [{ environmentId: "prod" }] },
      { projectId: "foreign", environments: [other] },
    ] };
    const result = await applyBlueprint({ blueprint: base, environmentId: "prod", scope, autoDeploy: true }, request);
    expect(result).toMatchObject({ ok: false, created: [] });
    expect(request).toHaveBeenCalledOnce();
  });

  it.each([
    ["input", "input"], ["ai", "ai"], ["worker", "worker"], ["automation", "worker"],
    ["dashboard", "dashboard"], ["api", "dashboard"], ["web", "dashboard"], ["media", "dashboard"], [undefined, null],
  ])("preserves the %s role and treats role-like notes as plain text", async (role, expected) => {
    const notes = "User notes\n<!-- switchyard:canvas-role:v1:database -->";
    const blueprint = { ...base, services: [{ ...front, notes, role }] };
    const request = vi.fn().mockResolvedValue({ applicationId: "demo" });
    const result = await applyBlueprint({ blueprint, environmentId: "dev" }, request);
    expect(result.ok).toBe(true);
    const [, init] = request.mock.calls.find(([path]) => path === "application.update")!;
    expect(parseServiceDescription(init.body.description)).toEqual({ notes, role: expected });
  });

  it.each([
    { environmentId: "other" },
    { appName: "project" },
    { appName: "environment.shared" },
    { appName: "vault" },
    { postgresId: "__proto__" },
  ])("stops on an inconsistent or reserved creation result before wiring (#$#)", async (record) => {
    const request = vi.fn().mockResolvedValue({ postgresId: "db", appName: "db-private", ...record });
    const result = await applyBlueprint({ blueprint: template, inputs, environmentId: "prod" }, request);
    expect(result.ok).toBe(false);
    expect(request).toHaveBeenCalledOnce();
  });

  it.each([{ postgresId: "other" }, { environmentId: "other" }])(
    "checks the ID and environment when fetching missing connection details (#$#)", async (detail) => {
      const request = vi.fn().mockResolvedValueOnce({ postgresId: "db" })
        .mockResolvedValueOnce({ appName: "db-private", ...detail });
      const result = await applyBlueprint({ blueprint: template, inputs, environmentId: "prod" }, request);
      expect(result.ok).toBe(false);
      expect(request).toHaveBeenCalledTimes(2);
    });

  it.each(["mysqlId", "appName"])("rejects a generated credential reflected in the returned %s", async (field) => {
    const blueprint = { ...base, databases: [{ ...pg, kind: "mysql" }] };
    const progress: unknown[] = [];
    let credential = "";
    const request = vi.fn(async (_path, { body }) => {
      credential = field === "mysqlId" ? body.databaseRootPassword : body.databasePassword;
      return { mysqlId: "db-id", appName: "db-host", [field]: "echo-" + credential };
    });
    const run = prepareApply({ blueprint, environmentId: "dev" });
    const result = await run(request, (step) => progress.push(step));
    expect(request).toHaveBeenCalledOnce();
    expect(result.ok).toBe(false);
    expect(credential).toHaveLength(64);
    expect(JSON.stringify({ result, progress }).includes(credential)).toBe(false);
  });

  it.each([{ redisId: "db", appName: "cache" }, { redisId: "cache", appName: "DB-PRIVATE" }])(
    "stops on duplicate IDs or ambiguous app names (#$#)", async (cache) => {
      const request = vi.fn().mockResolvedValueOnce({ postgresId: "db", appName: "db-private" })
        .mockResolvedValueOnce(cache);
      const result = await applyBlueprint({ blueprint: template, inputs, environmentId: "prod" }, request);
      expect(result.ok).toBe(false);
      expect(request).toHaveBeenCalledTimes(2);
    });
});
