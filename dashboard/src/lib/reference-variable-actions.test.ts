import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { duplicateServiceAction, loadServiceEnvAction, saveApplicationEnvAction, saveComposeEnvAction, saveEnvironmentAction } from "../app/actions";
import { deployOptionsAction } from "../app/deploy-actions";
import { getReferenceCatalogAction } from "../app/shared-variable-actions";
import { applicationAction, request } from "./dokploy";
import { readReferenceEnvironment, storeReferenceEnvironment } from "./reference-environment";
import { variableValues } from "./shared-variables";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(), openSession: vi.fn(),
  redirect: new Error("NEXT_REDIRECT"),
}));
vi.mock("server-only", () => ({}));
vi.mock("./docker", () => ({}));
vi.mock("./session", () => ({
  SESSION_COOKIE: "reference-test-session", openSession: mocks.openSession,
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => ({ value: "sealed-user-session" }) }),
}));
vi.mock("next/navigation", () => ({
  redirect: () => { throw mocks.redirect; },
  unstable_rethrow: (error: unknown) => { if (error === mocks.redirect) throw error; },
}));

const source = "# retain my source\r\nDATABASE_URL='${{Postgres.DATABASE_URL}}' # private database\r\nPORT=3000\r\n";
const password = "reference-test-db-password";

interface ApiCall { path: string; method: string; body?: Record<string, unknown>; headers: Headers }

function installApi(env = source) {
  const app = {
    applicationId: "app-1", name: "Web", appName: "web-1234", env,
    applicationStatus: "done", sourceType: "git", buildArgs: "NODE_VERSION=22",
    buildSecrets: "TOKEN=private-build-secret", createEnvFile: true,
  };
  const database = {
    postgresId: "db-1", name: "Postgres", appName: "postgres-zd9k",
    databaseUser: "appuser", databaseName: "appdb", databasePassword: password,
    externalPort: null, env: null,
  };
  const tree = [{
    projectId: "project-1", name: "Owned project", env: "",
    environments: [{
      environmentId: "env-1", name: "production",
      applications: [{ applicationId: "app-1" }], postgres: [{ postgresId: "db-1" }],
      mysql: [], mariadb: [], mongo: [], redis: [], compose: [],
    }, { environmentId: "env-2", name: "staging", applications: [] as { applicationId: string }[] }],
  }];
  const failures = new Map<string, { status: number; body: string }>();
  const calls: ApiCall[] = [];
  const queuedEnvironments: string[] = [];
  mocks.fetch.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/api\//, "") + url.search;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    calls.push({ path, method: init?.method ?? "GET", body, headers: new Headers(init?.headers) });
    const failure = failures.get(path);
    if (failure) return new Response(failure.body, { status: failure.status });
    if (path === "project.all") return Response.json(tree);
    if (path === "user.get") return Response.json({ role: "member" });
    if (path === "application.one?applicationId=app-1") return Response.json(app);
    if (path === "postgres.one?postgresId=db-1") return Response.json(database);
    if (path.startsWith("environment.one?environmentId=env-")) return Response.json({ env: "" });
    if (path === "application.saveEnvironment") {
      app.env = body?.env as string;
      return Response.json(true);
    }
    if (path === "application.deploy" || path === "application.redeploy") {
      queuedEnvironments.push(app.env);
      return Response.json(true);
    }
    throw new Error(`Unexpected mocked API request: ${path}`);
  });
  return { app, database, tree, failures, calls, queuedEnvironments, mutations: () => calls.filter((call) => call.method === "POST") };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.fetch.mockReset();
  mocks.openSession.mockReturnValue({ dokployCookie: "current-user-cookie" });
  vi.stubGlobal("fetch", mocks.fetch);
});
afterEach(() => vi.unstubAllGlobals());

describe("service reference picker", () => {
  const catalog = () => getReferenceCatalogAction("project-1", "env-1", "application", "app-1");

  it("uses the caller's session and returns names only from the authorized environment", async () => {
    const state = installApi("KEY=private-env-value\nAI=${{switchyard-ai-key:sealed-key}}");
    state.tree[0].environments[1].applications.push({ applicationId: "other-project" });
    const result = await catalog();
    expect(result).toMatchObject({ ok: true, catalog: { services: [
      { name: "Web", keys: ["KEY"], current: true },
      { name: "Postgres", keys: expect.arrayContaining(["DATABASE_URL", "PGPASSWORD"]), engine: "postgres" },
    ] } });
    const payload = JSON.stringify(result);
    for (const secret of [password, "private-env-value", "sealed-key", "private-build-secret", "postgresql://"]) {
      expect(payload).not.toContain(secret);
    }
    expect(state.calls.map(call => call.path)).toEqual([
      "project.all", "application.one?applicationId=app-1", "postgres.one?postgresId=db-1",
    ]);
    for (const call of state.calls) expect(call.headers.get("Cookie")).toBe("current-user-cookie");
    expect(state.mutations()).toEqual([]);
  });

  it("checks the consumer scope before reading any siblings, including nested ownership columns", async () => {
    const state = installApi();
    expect((await getReferenceCatalogAction("project-1", "env-2", "application", "app-1")).ok).toBe(false);
    expect(state.calls.map(call => call.path)).toEqual(["project.all"]);
    Object.assign(state.database, { environment: { project: { projectId: "different" } } });
    expect((await catalog()).ok).toBe(false);
  });

  it("rejects duplicate sibling ownership before reading service details", async () => {
    const state = installApi();
    Object.assign(state.tree[0].environments[1], { postgres: [{ postgresId: "db-1" }] });
    expect((await catalog()).ok).toBe(false);
    expect(state.calls.map(call => call.path)).toEqual(["project.all"]);
  });

  it("omits restricted services and preserves expired-session redirects", async () => {
    const state = installApi();
    state.failures.set("postgres.one?postgresId=db-1", { status: 403, body: "private-error" });
    const result = await catalog();
    expect(result).toMatchObject({ ok: true, catalog: { services: [{ name: "Web" }] } });
    expect(JSON.stringify(result)).not.toMatch(/Postgres|private-error/);
    state.failures.set("postgres.one?postgresId=db-1", { status: 401, body: "expired" });
    await expect(catalog()).rejects.toBe(mocks.redirect);
  });

  it("retains shared alias source while refreshing its runtime scope", async () => {
    const state = installApi("");
    Object.assign(state.tree[0], { env: "TOKEN=first" });
    const raw = "VALUE=${{shared.TOKEN}}";
    expect(await saveApplicationEnvAction("app-1", raw)).toEqual({ ok: true, env: raw });
    expect(variableValues(state.app.env).VALUE).toBe("${{project.TOKEN}}");
    const api = mocks.fetch.getMockImplementation()!;
    mocks.fetch.mockImplementation(async (url: string, init?: RequestInit) =>
      url.includes("environment.one") ? Response.json({ env: "TOKEN=second" }) : api(url, init));
    await applicationAction("app-1", "deploy");
    expect(variableValues(state.queuedEnvironments[0]).VALUE).toBe("${{environment.TOKEN}}");
    expect(readReferenceEnvironment(state.app.env)).toBe(raw);
  });
});

describe("reference variable actions and request interception", () => {
  it("requires ownership even when the caller omits the original editor contents", async () => {
    const state = installApi();
    expect((await saveComposeEnvAction("not-owned", "A=1")).ok).toBe(false);
    expect((await saveEnvironmentAction("postgres", "not-owned", "A=1")).ok).toBe(false);
    expect(state.calls.map(({ path }) => path)).toEqual(["project.all", "project.all"]);
  });

  it.each([{ applicationId: "other" }, { environmentId: "env-2" }, { projectId: "other" }])(
    "does not return or update variables if service details contradict the authorized tree %j", async (identity) => {
      const state = installApi("PRIVATE=private-value");
      Object.assign(state.app, identity);
      const result = await loadServiceEnvAction("application", "app-1");
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain("private-value");
      expect((await saveApplicationEnvAction("app-1", "A=1")).ok).toBe(false);
      expect(state.mutations()).toEqual([]);
    });

  it("saves materialized variables and reopens the exact raw source using the current user's cookie", async () => {
    const state = installApi("");

    expect(await saveApplicationEnvAction("app-1", source)).toEqual({ ok: true, env: source });
    expect(variableValues(state.app.env).DATABASE_URL).toBe(`postgresql://appuser:${password}@postgres-zd9k:5432/appdb`);
    expect(readReferenceEnvironment(state.app.env)).toBe(source);
    expect(await loadServiceEnvAction("application", "app-1")).toEqual({ ok: true, env: source });
    expect(state.mutations()).toHaveLength(1);
    expect(state.mutations()[0].body).toMatchObject({
      applicationId: "app-1", buildArgs: "NODE_VERSION=22",
      buildSecrets: "TOKEN=private-build-secret", createEnvFile: true,
    });
    for (const call of state.calls) expect(call.headers.get("Cookie")).toBe("current-user-cookie");
  });

  it.each([
    ["DATABASE_URL=${{Missing.DATABASE_URL}}", "Missing", "Postgres (postgres-zd9k)"],
    ["DATABASE_URL=${{Postgres.MISSING_VARIABLE}}", "MISSING_VARIABLE", "DATABASE_URL"],
  ])("returns actionable save warnings and sends no mutations for %s", async (raw, missing, available) => {
    const state = installApi("");

    const result = await saveApplicationEnvAction("app-1", raw);

    expect(result).toMatchObject({ ok: false, error: expect.stringContaining(missing) });
    expect(result).toMatchObject({ error: expect.stringContaining(available) });
    expect(JSON.stringify(result)).not.toContain(password);
    expect(state.mutations()).toEqual([]);
  });

  it.each(["deploy", "redeploy"] as const)("returns an actionable %s error before any upstream mutation", async (kind) => {
    const state = installApi("DATABASE_URL=${{Postgres.MISSING_VARIABLE}}");

    const result = await deployOptionsAction("app-1", { kind });

    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("MISSING_VARIABLE") });
    expect(result).toMatchObject({ error: expect.stringContaining("DATABASE_URL") });
    expect(JSON.stringify(result)).not.toContain(password);
    expect(state.mutations()).toEqual([]);
    expect(state.queuedEnvironments).toEqual([]);
  });

  it.each(["deploy", "redeploy"] as const)("materializes current credentials before the %s API call", async (kind) => {
    const state = installApi();
    state.app.applicationStatus = kind === "deploy" ? "idle" : "done";
    state.database.databasePassword = "fresh-password-before-deployment";

    expect(await deployOptionsAction("app-1", { kind })).toEqual({ ok: true });

    expect(state.mutations().map(({ path }) => path)).toEqual(["application.saveEnvironment", `application.${kind}`]);
    expect(state.queuedEnvironments).toHaveLength(1);
    expect(variableValues(state.queuedEnvironments[0]).DATABASE_URL)
      .toBe("postgresql://appuser:fresh-password-before-deployment@postgres-zd9k:5432/appdb");
    expect(readReferenceEnvironment(state.app.env)).toBe(source);
    for (const call of state.calls) expect(call.headers.get("Cookie")).toBe("current-user-cookie");
  });

  it.each(["deploy", "redeploy"] as const)("blocks saving and %s after access to a saved database link is revoked", async (kind) => {
    const state = installApi("");
    expect(await saveApplicationEnvAction("app-1", source)).toMatchObject({ ok: true });
    expect(state.app.env).toContain(password);
    state.calls.length = 0;
    state.failures.set("postgres.one?postgresId=db-1", { status: 403, body: "Access denied" });
    const failed = { ok: false, error: expect.stringContaining('Unknown service "Postgres"') };
    const save = await saveApplicationEnvAction("app-1", `${source}LOG_LEVEL=debug\n`);
    const deploy = await deployOptionsAction("app-1", { kind });
    expect(save).toMatchObject(failed);
    expect(deploy).toMatchObject(failed);
    expect(JSON.stringify([save, deploy])).not.toContain(password);
    expect(state.mutations()).toEqual([]);
    expect(state.queuedEnvironments).toEqual([]);
  });

  it("also intercepts the lifecycle application deploy wrapper", async () => {
    const state = installApi();

    await applicationAction("app-1", "deploy");

    expect(state.mutations().map(({ path }) => path)).toEqual(["application.saveEnvironment", "application.deploy"]);
    expect(readReferenceEnvironment(state.queuedEnvironments[0])).toBe(source);
  });

  it("does not redeploy a cached database URL as plain text after reference metadata is damaged", async () => {
    const stored = storeReferenceEnvironment(source, source.replace("${{Postgres.DATABASE_URL}}", password));
    const state = installApi(stored.slice(0, -40));
    state.failures.set("postgres.one?postgresId=db-1", { status: 403, body: "Access denied" });
    const result = await deployOptionsAction("app-1", { kind: "redeploy" });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("Cannot verify saved variable references") });
    expect(JSON.stringify(result)).not.toContain(password);
    expect(state.mutations()).toEqual([]);
    expect(state.queuedEnvironments).toEqual([]);
  });

  it("keeps the reference source readable when a managed PORT is added to an older reference app", async () => {
    const raw = "DATABASE_URL=${{Postgres.DATABASE_URL}}";
    const state = installApi(storeReferenceEnvironment(raw, `DATABASE_URL=postgresql://appuser:${password}@postgres-zd9k:5432/appdb`));
    Object.assign(state.app, { domains: [{ domainId: "domain-1", host: "web.example.test", port: 3000 }] });

    expect(await deployOptionsAction("app-1", { kind: "redeploy" })).toEqual({ ok: true });
    expect(readReferenceEnvironment(state.app.env)).toContain(raw);
    expect(variableValues(state.queuedEnvironments[0])).toMatchObject({ PORT: "3000" });
    // A corrupted marker only shows on the deploy after the injection.
    expect(await deployOptionsAction("app-1", { kind: "redeploy" })).toEqual({ ok: true });
  });

  it.each<[string, (env: string) => string, Record<string, string>, string]>([
    ["a variable was added", (env) => `${env}LOG_LEVEL=debug\n`,
      { DATABASE_URL: "${{Postgres.DATABASE_URL}}", PORT: "3000", LOG_LEVEL: "debug" }, "rotated"],
    ["the linked variable got another value", (env) => env.replace(password, "mine"),
      { DATABASE_URL: "postgresql://appuser:mine@postgres-zd9k:5432/appdb", PORT: "3000" }, "mine"],
  ])("opens, deploys and saves variables after %s outside the dashboard", async (_change, edit, expected, deployedPassword) => {
    const url = `postgresql://appuser:${password}@postgres-zd9k:5432/appdb`;
    const state = installApi(edit(storeReferenceEnvironment(source, source.replace("${{Postgres.DATABASE_URL}}", url))));
    state.database.databasePassword = "rotated";

    const opened = await loadServiceEnvAction("application", "app-1");
    expect(opened).toMatchObject({ ok: true, env: expect.stringContaining("# retain my source") });
    const env = opened.ok ? opened.env : "";
    expect({ ...variableValues(env) }).toEqual(expected);
    expect(await deployOptionsAction("app-1", { kind: "redeploy" })).toEqual({ ok: true });
    expect(await saveApplicationEnvAction("app-1", `${env}SAVED=1\n`)).toEqual({ ok: true, env: `${env}SAVED=1\n` });
    expect(await deployOptionsAction("app-1", { kind: "redeploy" })).toEqual({ ok: true });

    const deployed = { ...expected, DATABASE_URL: `postgresql://appuser:${deployedPassword}@postgres-zd9k:5432/appdb` };
    expect(state.queuedEnvironments.map((queued) => ({ ...variableValues(queued) }))).toEqual([deployed, { ...deployed, SAVED: "1" }]);
  });

  it("keeps what another tab saved and a deployment refreshed since this one was opened", async () => {
    const state = installApi("");
    const deployed = `${source}FIRST=1\r\n`;
    expect(await saveApplicationEnvAction("app-1", deployed, "")).toEqual({ ok: true, env: deployed });
    state.database.databasePassword = "rotated";
    expect(await deployOptionsAction("app-1", { kind: "redeploy" })).toEqual({ ok: true });

    // This tab was opened when only the source was there.
    expect(await saveApplicationEnvAction("app-1", `${source}SECOND=2\r\n`, source))
      .toEqual({ ok: true, env: `${source}SECOND=2\r\nFIRST=1\r\n` });
    expect({ ...variableValues(state.app.env) }).toEqual({
      DATABASE_URL: "postgresql://appuser:rotated@postgres-zd9k:5432/appdb", PORT: "3000", FIRST: "1", SECOND: "2",
    });
    const saved = state.app.env;
    expect(await saveApplicationEnvAction("app-1", `${source}FIRST=private-mine\r\n`, source))
      .toEqual({ ok: false, error: "Nothing was saved: FIRST was changed somewhere else too. Reload the page to see its new value." });
    expect(state.app.env).toBe(saved);
  });

  it.each([
    ["postgres", "db-1", (env: string, loaded: string) => saveEnvironmentAction("postgres", "db-1", env, loaded)],
    ["compose", "stack-1", (env: string, loaded: string) => saveComposeEnvAction("stack-1", env, loaded)],
  ] as const)("keeps what somebody else saved for a %s service", async (type, id, save) => {
    const state = installApi("");
    Object.assign(state.tree[0].environments[0], { compose: [{ composeId: "stack-1" }] });
    let env = "A=1\nTHEIRS=1\n";
    const api = mocks.fetch.getMockImplementation()!;
    mocks.fetch.mockImplementation(async (input: string, init?: RequestInit) => {
      const path = input.split("/api/")[1];
      if (path === `${type}.one?${type}Id=${id}`) return Response.json({ ...state.database, name: "Service", env });
      if (path !== `${type}.saveEnvironment`) return api(input, init);
      env = JSON.parse(String(init?.body)).env;
      return Response.json(true);
    });

    expect(await save("A=1\nMINE=1\n", "A=1\n")).toEqual({ ok: true, env: "A=1\nMINE=1\nTHEIRS=1\n" });
    expect({ ...variableValues(env) }).toEqual({ A: "1", MINE: "1", THEIRS: "1" });
  });

  it.each([
    ["after its database was renamed", "owner", "env-1", true],
    ["by a member without access to its database", "member", "env-1", false],
    ["by a member into an environment without its database", "member", "env-2", false],
  ])("duplicates an app %s", async (_when, role, environmentId, works) => {
    const state = installApi("");
    Object.assign(state.app, { sourceType: "docker", dockerImage: "nginx:alpine" });
    expect(await saveApplicationEnvAction("app-1", source)).toMatchObject({ ok: true });
    state.database.name = "Main database";
    if (role === "member") state.tree[0].environments[0].postgres = [];
    let copy = "";
    const api = mocks.fetch.getMockImplementation()!;
    mocks.fetch.mockImplementation(async (input: string, init?: RequestInit) => {
      const path = input.split("/api/")[1];
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      if (path === "user.get") return Response.json({ role });
      if (path.startsWith("mounts.listByServiceId")) return Response.json([]);
      if (path === "application.one?applicationId=app-2") return Response.json({ name: "copy", appName: "copy-1", env: copy });
      if (path === "application.create") {
        state.tree[0].environments.find((env) => env.environmentId === body.environmentId)!.applications.push({ applicationId: "app-2" });
        return Response.json({ applicationId: "app-2" });
      }
      if (body.applicationId !== "app-2") return api(input, init);
      if (path === "application.saveEnvironment") copy = body.env;
      return Response.json(true);
    });

    expect(await duplicateServiceAction({ kind: "application", id: "app-1" }, "copy", environmentId))
      .toEqual(works ? { ok: true, id: "app-2" } : { ok: false, error: expect.stringContaining('Variable "DATABASE_URL": Unknown service "Postgres"') });
    expect(variableValues(copy)).toEqual(works ? variableValues(state.app.env) : {});
    expect(readReferenceEnvironment(copy)).toBe(works ? source : "");
  });

  it.each(["postgres.one?postgresId=db-1", "application.saveEnvironment"])("redacts echoed backend credentials during save at %s", async (path) => {
    const state = installApi("");
    state.failures.set(path, { status: 500, body: `Rejected password=${password}` });

    expect(await saveApplicationEnvAction("app-1", source)).toEqual({ ok: false, error: "Could not save application variables." });
    expect(state.queuedEnvironments).toEqual([]);
  });

  it.each(["postgres.one?postgresId=db-1", "application.saveEnvironment", "application.redeploy"])("redacts echoed backend credentials during deployment at %s", async (path) => {
    const state = installApi();
    state.failures.set(path, { status: 500, body: `Rejected password=${password}` });

    expect(await deployOptionsAction("app-1", { kind: "redeploy" }))
      .toEqual({ ok: false, error: "Could not apply deployment option. Please try again." });
  });

  it("preserves the session redirect in intercepted requests before contacting Dokploy", async () => {
    const state = installApi();
    mocks.openSession.mockReturnValue(null);

    await expect(request("application.deploy", { method: "POST", body: { applicationId: "app-1" } }))
      .rejects.toBe(mocks.redirect);
    expect(state.calls).toEqual([]);
  });

  it("preserves an expired-session redirect while refreshing a referenced database", async () => {
    const state = installApi();
    state.failures.set("postgres.one?postgresId=db-1", { status: 401, body: "Expired" });

    await expect(request("application.redeploy", { method: "POST", body: { applicationId: "app-1" } }))
      .rejects.toBe(mocks.redirect);
    expect(state.mutations()).toEqual([]);
  });
});
