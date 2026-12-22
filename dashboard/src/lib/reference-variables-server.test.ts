import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareReferenceDeployment, prepareReferenceEnvironment } from "./reference-variables-server";
import { readReferenceEnvironment, ReferenceVariableError, storeReferenceEnvironment } from "./reference-environment";
import { variableValues } from "./shared-variables";

const mocks = vi.hoisted(() => ({ redirect: new Error("NEXT_REDIRECT") }));
vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({
  unstable_rethrow: (error: unknown) => {
    if (error === mocks.redirect) throw error;
  },
}));

type Request = Parameters<typeof prepareReferenceDeployment>[0];
type RequestInit = NonNullable<Parameters<Request>[1]>;
interface Call { path: string; init?: RequestInit }

const raw = "# keep original source\r\nURL='${{Postgres.DATABASE_URL}}' # connection\r\nPGPASSWORD=${{postgres-zd9k.PGPASSWORD}}\r\n";
const appPath = "application.one?applicationId=app-1";
const databasePath = "postgres.one?postgresId=db-1";

function fixture(source = raw, password = "fresh:@/# password") {
  const tree = [{
    projectId: "project-owned",
    env: "PROJECT_NAME=owned",
    environments: [{
      environmentId: "env-owned",
      applications: [{ applicationId: "app-1" }],
      postgres: [{ postgresId: "db-1" }],
    }, {
      environmentId: "env-other",
      applications: [{ applicationId: "other-env-app" }],
      postgres: [{ postgresId: "other-env-db" }],
    }],
  }, {
    projectId: "project-other",
    env: "PROJECT_NAME=other",
    environments: [{
      environmentId: "env-other-project",
      applications: [{ applicationId: "other-project-app" }],
      postgres: [{ postgresId: "other-project-db" }],
    }],
  }];
  const app: Record<string, unknown> = {
    name: "Web", appName: "web-1234", env: source,
    buildArgs: "NODE_VERSION=22", buildSecrets: "PRIVATE_BUILD_TOKEN=build-secret", createEnvFile: true,
  };
  const database: Record<string, unknown> = {
    name: "Postgres", appName: "postgres-zd9k", env: null,
    databaseUser: "dbuser", databaseName: "appdb", databasePassword: password, externalPort: null,
  };
  const responses = new Map<string, unknown>([
    ["project.all", tree],
    ["environment.one?environmentId=env-owned", { env: "APP_MODE=production" }],
    [appPath, app],
    [databasePath, database],
  ]);
  const failures = new Map<string, unknown>();
  const calls: Call[] = [];
  const queuedEnvironments: string[] = [];
  const request: Request = async <T>(path: string, init?: RequestInit): Promise<T> => {
    calls.push({ path, init });
    if (failures.has(path)) throw failures.get(path);
    if (path === "application.saveEnvironment") {
      app.env = (init?.body as { env: string }).env;
      return true as T;
    }
    if (path === "application.deploy" || path === "application.redeploy") {
      queuedEnvironments.push(app.env as string);
      return true as T;
    }
    if (!responses.has(path)) throw new Error(`Unexpected fixture request: ${path}`);
    return responses.get(path) as T;
  };
  const mutations = () => calls.filter(({ init }) => init?.method === "POST");
  return { request, app, database, tree, responses, failures, calls, queuedEnvironments, mutations };
}

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_HOST_IP", "192.0.2.10");
  vi.stubEnv("DOKPLOY_ORIGIN", "http://dokploy.invalid");
});
afterEach(() => vi.unstubAllEnvs());

describe("prepareReferenceDeployment", () => {
  it.each(["application.deploy", "application.redeploy"])("persists fresh database credentials before the caller queues %s", async (procedure) => {
    const previous = raw.replace("${{Postgres.DATABASE_URL}}", "postgresql://old-user:old-password@old-host/app")
      .replace("${{postgres-zd9k.PGPASSWORD}}", "old-password");
    const state = fixture(storeReferenceEnvironment(raw, previous));

    await prepareReferenceDeployment(state.request, "application", "app-1");
    await state.request(procedure, { method: "POST", body: { applicationId: "app-1" } });

    expect(state.mutations().map(({ path }) => path)).toEqual(["application.saveEnvironment", procedure]);
    expect(state.queuedEnvironments).toHaveLength(1);
    const queued = state.queuedEnvironments[0];
    expect(variableValues(queued)).toMatchObject({
      URL: "postgresql://dbuser:fresh%3A%40%2F%23%20password@postgres-zd9k:5432/appdb",
      PGPASSWORD: "fresh:@/# password",
    });
    expect(queued).not.toContain("old-password");
    expect(readReferenceEnvironment(queued)).toBe(raw);
  });

  it("only prepares and saves, leaving deployment queuing to its caller", async () => {
    const state = fixture();

    await prepareReferenceDeployment(state.request, "application", "app-1");

    expect(state.mutations().map(({ path }) => path)).toEqual(["application.saveEnvironment"]);
    expect(state.queuedEnvironments).toEqual([]);
    expect(state.calls.some(({ path }) => /\.(?:deploy|redeploy)$/.test(path))).toBe(false);
  });

  it("preserves application build arguments, build secrets, and the env-file setting", async () => {
    const state = fixture();

    await prepareReferenceDeployment(state.request, "application", "app-1");

    expect(state.mutations()[0].init?.body).toMatchObject({
      applicationId: "app-1", buildArgs: "NODE_VERSION=22",
      buildSecrets: "PRIVATE_BUILD_TOKEN=build-secret", createEnvFile: true,
    });
  });

  it("preserves explicit empty build settings and a disabled env-file setting", async () => {
    const state = fixture();
    Object.assign(state.app, { buildArgs: "", buildSecrets: "", createEnvFile: false });

    await prepareReferenceDeployment(state.request, "application", "app-1");

    expect(state.mutations()[0].init?.body).toMatchObject({ buildArgs: "", buildSecrets: "", createEnvFile: false });
  });

  it("performs no mutation or scope lookup for ordinary variables", async () => {
    const source = "# ordinary variables\nA='keep this'\nB=literal-value\n";
    const state = fixture(source);

    await prepareReferenceDeployment(state.request, "application", "app-1");

    expect(state.calls.map(({ path }) => path)).toEqual([appPath]);
    expect(state.mutations()).toEqual([]);
    expect(state.app.env).toBe(source);
  });

  it("refreshes credentials on each preparation without overwriting raw reference expressions", async () => {
    const state = fixture(raw, "first-password");
    await prepareReferenceDeployment(state.request, "application", "app-1");
    state.database.databasePassword = "rotated-password";

    await prepareReferenceDeployment(state.request, "application", "app-1");

    expect(state.mutations()).toHaveLength(2);
    expect(variableValues(state.app.env as string).PGPASSWORD).toBe("rotated-password");
    expect(readReferenceEnvironment(state.app.env as string)).toBe(raw);
  });

  it("keeps refreshing links to a service that was renamed, until it is deleted", async () => {
    const state = fixture();
    await prepareReferenceDeployment(state.request, "application", "app-1");
    Object.assign(state.database, { name: "Main database", databasePassword: "rotated-password" });

    await prepareReferenceDeployment(state.request, "application", "app-1");
    expect(variableValues(state.app.env as string).PGPASSWORD).toBe("rotated-password");
    expect(readReferenceEnvironment(state.app.env as string)).toBe(raw);
    const saved = await prepareReferenceEnvironment(state.request, "application", "app-1", `${raw}ADDED=1\n`);
    expect(variableValues(saved)).toMatchObject({ URL: expect.stringContaining("rotated-password@postgres-zd9k"), ADDED: "1" });

    state.tree[0].environments[0].postgres = [];
    await expect(prepareReferenceDeployment(state.request, "application", "app-1")).rejects.toThrow('Unknown service "Postgres"');
  });

  describe.each(["left out of the project list", "refused"])("when a linked service is %s", (how) => {
    function hide(state: ReturnType<typeof fixture>, role: string) {
      if (how === "refused") state.failures.set(databasePath, Object.assign(new Error("private-backend-detail"), { status: 403 }));
      else state.tree[0].environments[0].postgres = [];
      state.responses.set("user.get", { role });
      state.calls.length = 0;
    }

    it("deploys with the values of the last save for a member, who may not see it", async () => {
      const state = fixture();
      await prepareReferenceDeployment(state.request, "application", "app-1");
      const saved = state.app.env;
      hide(state, "member");

      expect(await prepareReferenceDeployment(state.request, "application", "app-1")).toContain("fresh:@/# password");
      expect(state.mutations()).toEqual([]);
      expect(state.app.env).toBe(saved);
    });

    it("lets a member change other variables, but not add a link to it", async () => {
      const state = fixture();
      await prepareReferenceDeployment(state.request, "application", "app-1");
      hide(state, "member");

      const saved = await prepareReferenceEnvironment(state.request, "application", "app-1", `${raw}ADDED=1\n`);
      expect(variableValues(saved)).toEqual({ ...variableValues(state.app.env as string), ADDED: "1" });
      expect(readReferenceEnvironment(saved)).toBe(`${raw}ADDED=1\n`);
      await expect(prepareReferenceEnvironment(state.request, "application", "app-1", `${raw}ADDED=\${{Postgres.PGUSER}}\n`))
        .rejects.toThrow('Variable "ADDED": Unknown service "Postgres"');
    });

    it.each([
      ["several links", "URL=postgres://${{Postgres.PGUSER}}:${{Postgres.PGPASSWORD}}@${{Postgres.PGHOST}}/x"],
      ["the same link twice", "URL=${{Postgres.PGHOST}},${{Postgres.PGHOST}}"],
      ["a link next to one of the app's own variables", "PORT=5\nURL=${{Postgres.PGHOST}}${{PORT}}"],
      ["links and a shared variable without anything in between", "URL=${{environment.APP_MODE}}${{Postgres.PGUSER}}${{Postgres.PGPASSWORD}}"],
      ["a link through one of the app's own variables", "USER=${{Postgres.PGUSER}}\nURL='${{USER}}:${{Postgres.PGPASSWORD}}'"],
    ])("lets a member save and deploy a variable with %s", async (_, source) => {
      const state = fixture(source);
      await prepareReferenceDeployment(state.request, "application", "app-1");
      const saved = variableValues(state.app.env as string);
      hide(state, "member");

      await prepareReferenceDeployment(state.request, "application", "app-1");
      expect(state.mutations()).toEqual([]);
      const added = await prepareReferenceEnvironment(state.request, "application", "app-1", `${source}\nADDED=1`);
      expect(variableValues(added)).toEqual({ ...saved, ADDED: "1" });
      expect(readReferenceEnvironment(added)).toBe(`${source}\nADDED=1`);
    });

    it("lets a member deploy an app with a link to an app they see, which links to it", async () => {
      const state = fixture("COPY=${{API.HOST}}/${{API.PASSWORD}}");
      state.tree[0].environments[0].applications.push({ applicationId: "app-2" });
      const saved = (env: string) => storeReferenceEnvironment(env, "HOST=filled-in", new Map([["postgres", "postgres-zd9k"]]));
      const api = { name: "API", appName: "api-5678", env: saved("HOST=one\nPASSWORD=<${{Postgres.PGPASSWORD}}>") };
      state.responses.set("application.one?applicationId=app-2", api);
      await prepareReferenceDeployment(state.request, "application", "app-1");
      expect(variableValues(state.app.env as string).COPY).toBe("one/<fresh:@/# password>");
      hide(state, "member");
      api.env = saved("HOST=two\nPASSWORD=(${{Postgres.PGPASSWORD}})");

      await prepareReferenceDeployment(state.request, "application", "app-1");
      expect(variableValues(state.app.env as string).COPY).toBe("two/(fresh:@/# password)");
    });

    it("fills in the variables that a member sees and changes next to a link", async () => {
      const state = fixture("PORT=5\nURL=${{Postgres.PGPASSWORD}}${{PORT}}-${{environment.APP_MODE}}", "x1");
      await prepareReferenceDeployment(state.request, "application", "app-1");
      expect(variableValues(state.app.env as string).URL).toBe("x15-production");
      hide(state, "member");
      state.responses.set("environment.one?environmentId=env-owned", { env: "APP_MODE=test" });

      // The old value also ends in 15 and must not pass for the new one.
      const saved = await prepareReferenceEnvironment(state.request, "application", "app-1", "PORT=15\nURL=${{Postgres.PGPASSWORD}}${{PORT}}-${{environment.APP_MODE}}");
      expect(variableValues(saved)).toEqual({ PORT: "15", URL: "x115-test" });
    });

    it("keeps the message about the link when the person's role is not available", async () => {
      const state = fixture();
      await prepareReferenceDeployment(state.request, "application", "app-1");
      hide(state, "member");
      state.failures.set("user.get", new Error("private-backend-detail"));
      await expect(prepareReferenceDeployment(state.request, "application", "app-1")).rejects.toThrow('Variable "URL": Unknown service "Postgres"');
      state.failures.set("user.get", mocks.redirect);
      await expect(prepareReferenceDeployment(state.request, "application", "app-1")).rejects.toBe(mocks.redirect);
    });

    it.each(["owner", "admin"])("tells the %s, who sees every service", async (role) => {
      const state = fixture();
      await prepareReferenceDeployment(state.request, "application", "app-1");
      hide(state, role);
      await expect(prepareReferenceDeployment(state.request, "application", "app-1")).rejects.toThrow('Variable "URL": Unknown service "Postgres"');
    });

    it("tells a member about a link that has no value yet", async () => {
      const state = fixture();
      hide(state, "member");
      await expect(prepareReferenceDeployment(state.request, "application", "app-1")).rejects.toThrow('Variable "URL": Unknown service "Postgres"');
      expect(state.mutations()).toEqual([]);
    });
  });

  it("asks for the person's role only when a link cannot be filled in", async () => {
    const state = fixture();
    await prepareReferenceDeployment(state.request, "application", "app-1");
    expect(state.calls.some(({ path }) => path === "user.get")).toBe(false);
  });

  it("does not rewrite an unchanged materialized snapshot", async () => {
    const state = fixture();
    await prepareReferenceDeployment(state.request, "application", "app-1");
    state.calls.length = 0;

    await prepareReferenceDeployment(state.request, "application", "app-1");

    expect(state.calls.some(({ path }) => path === databasePath)).toBe(true);
    expect(state.mutations()).toEqual([]);
  });

  it("keeps variables changed outside the dashboard and refreshes the links nobody touched", async () => {
    const filled = "URL=previous-value\nPGPASSWORD=previous-password\n";
    const state = fixture(storeReferenceEnvironment(raw, filled).replace("previous-value", "external-edit") + "ADDED=1\n");

    await prepareReferenceDeployment(state.request, "application", "app-1");

    expect({ ...variableValues(state.app.env as string) }).toEqual({ URL: "external-edit", PGPASSWORD: "fresh:@/# password", ADDED: "1" });
    expect(readReferenceEnvironment(state.app.env as string)).toBe("URL=external-edit\nPGPASSWORD=${{postgres-zd9k.PGPASSWORD}}\nADDED=1\n");
  });

  it.each([appPath, "project.all", databasePath, "application.saveEnvironment"])("redacts backend errors from %s", async (path) => {
    const state = fixture();
    const secret = "private-backend-password-sentinel";
    state.failures.set(path, new Error(`Rejected input containing ${secret}`));

    const error = await prepareReferenceDeployment(state.request, "application", "app-1")
      .then(() => null, (failure: unknown) => failure);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Could not prepare deployment variables. Check your session and service access, then retry.");
    expect((error as Error).message).not.toContain(secret);
    expect((error as Error).cause).toBeUndefined();
    expect(state.queuedEnvironments).toEqual([]);
  });

  it.each([appPath, "project.all", databasePath, "application.saveEnvironment"])("preserves the session redirect from %s", async (path) => {
    const state = fixture();
    state.failures.set(path, mocks.redirect);

    await expect(prepareReferenceDeployment(state.request, "application", "app-1")).rejects.toBe(mocks.redirect);
    expect(state.queuedEnvironments).toEqual([]);
  });
});

describe("prepareReferenceEnvironment", () => {
  it("returns ordinary source without fetching other services", async () => {
    const state = fixture();
    const source = "# Example: URL=${{Postgres.DATABASE_URL}}\nTOKEN=plain-value\n";

    expect(await prepareReferenceEnvironment(state.request, "application", "app-1", source)).toBe(source);
    expect(state.calls).toEqual([]);
  });

  it("validates and materializes on save without mutating or queuing anything", async () => {
    const state = fixture();

    const prepared = await prepareReferenceEnvironment(state.request, "application", "app-1", raw);

    expect(readReferenceEnvironment(prepared)).toBe(raw);
    expect(variableValues(prepared).PGPASSWORD).toBe("fresh:@/# password");
    expect(state.mutations()).toEqual([]);
    expect(state.queuedEnvironments).toEqual([]);
  });

  it.each([
    ["URL=${{Missing.DATABASE_URL}}", "Missing", "Postgres (postgres-zd9k)"],
    ["URL=${{Postgres.NOT_EXPORTED}}", "NOT_EXPORTED", "DATABASE_URL"],
  ])("rejects unknown references before any mutation: %s", async (source, missing, available) => {
    const state = fixture(source);

    const error = await prepareReferenceDeployment(state.request, "application", "app-1")
      .then(() => null, (failure: unknown) => failure);

    expect(error).toBeInstanceOf(ReferenceVariableError);
    expect((error as Error).message).toContain(missing);
    expect((error as Error).message).toContain(available);
    expect((error as Error).message).not.toContain("fresh:@/# password");
    expect(state.mutations()).toEqual([]);
  });

  it("only fetches services and shared variables from the consuming app's project/environment", async () => {
    const state = fixture();

    await prepareReferenceEnvironment(state.request, "application", "app-1", raw);

    expect(new Set(state.calls.map(({ path }) => path))).toEqual(new Set([
      "project.all", "environment.one?environmentId=env-owned", appPath, databasePath,
    ]));
    expect(state.calls.some(({ path }) => path.includes("other-env") || path.includes("other-project"))).toBe(false);
  });

  it("fills in links to an app whose variables were changed outside the dashboard", async () => {
    const state = fixture();
    state.tree[0].environments[0].applications.push({ applicationId: "app-2" });
    state.responses.set("application.one?applicationId=app-2", {
      name: "API", appName: "api-5678",
      env: storeReferenceEnvironment("PASSWORD=${{Postgres.PGPASSWORD}}\nMODE=old", "PASSWORD=previous\nMODE=old").replace("MODE=old", "MODE=new") + "ADDED=1\n",
    });
    const source = "PASSWORD=${{API.PASSWORD}}\nMODE=${{API.MODE}}\nADDED=${{API.ADDED}}";

    const prepared = await prepareReferenceEnvironment(state.request, "application", "app-1", source);

    expect(variableValues(prepared)).toMatchObject({ PASSWORD: "fresh:@/# password", MODE: "new", ADDED: "1" });
    expect(readReferenceEnvironment(prepared)).toBe(source);
  });

  it("fills in a new link to an app whose own link uses an old name", async () => {
    const state = fixture("OWN=${{Postgres.PGPASSWORD}}");
    await prepareReferenceDeployment(state.request, "application", "app-1");
    // Another database had the same name later. The other app means that one.
    state.database.name = "First";
    Object.assign(state.tree[0].environments[0], { applications: [{ applicationId: "app-1" }, { applicationId: "app-2" }], postgres: [{ postgresId: "db-1" }, { postgresId: "db-2" }] });
    const second = { ...state.database, name: "Postgres", appName: "postgres-2", databasePassword: "second" };
    state.responses.set("postgres.one?postgresId=db-2", second);
    const api = { name: "API", appName: "api-5678", env: "" };
    state.responses.set("application.one?applicationId=app-2", api);
    api.env = await prepareReferenceEnvironment(state.request, "application", "app-2", "PASSWORD=${{Postgres.PGPASSWORD}}");
    second.name = "Second";

    const saved = await prepareReferenceEnvironment(state.request, "application", "app-1", "OWN=${{Postgres.PGPASSWORD}}\nTHEIRS=${{API.PASSWORD}}");

    expect({ ...variableValues(saved) }).toEqual({ OWN: "fresh:@/# password", THEIRS: "second" });
  });

  it.each(["after the linked service was renamed", "by a member who may not see the linked service"])("fills in the links of a copied app %s", async (when) => {
    const state = fixture();
    await prepareReferenceDeployment(state.request, "application", "app-1");
    const original = state.app.env as string;
    state.tree[0].environments[0].applications.push({ applicationId: "app-2" });
    state.responses.set("application.one?applicationId=app-2", { name: "Copy", appName: "copy-5678", env: null });
    state.responses.set("user.get", { role: "member" });
    if (when.includes("renamed")) state.database.name = "Main database";
    else state.tree[0].environments[0].postgres = [];

    const copy = await prepareReferenceEnvironment(state.request, "application", "app-2", original);

    expect(variableValues(copy)).toEqual(variableValues(original));
    expect(readReferenceEnvironment(copy)).toBe(raw);
  });

  it("validates and preserves native project/environment references without reading unrelated service secrets", async () => {
    const state = fixture();
    const source = "PROJECT=${{project.PROJECT_NAME}}\nMODE=${{environment.APP_MODE}}";

    const prepared = await prepareReferenceEnvironment(state.request, "application", "app-1", source);

    expect(prepared).toBe(source);
    expect(readReferenceEnvironment(prepared)).toBe(source);
    expect(state.calls.map(({ path }) => path)).toEqual(["project.all", "environment.one?environmentId=env-owned"]);
  });

  it.each([
    ["application", "app-1", "DOKPLOY_DEPLOY_URL"],
    ["compose", "stack-1", "APP_NAME"],
    ["compose", "stack-1", "COMPOSE_PROJECT_NAME"],
    ["compose", "stack-1", "COMPOSE_PREFIX"],
    ["postgres", "db-1", "POSTGRES_PASSWORD"],
    ["mysql", "db-native", "MYSQL_ROOT_PASSWORD"],
    ["mariadb", "db-native", "MARIADB_PASSWORD"],
    ["mongo", "db-native", "MONGO_INITDB_DATABASE"],
    ["redis", "db-native", "REDIS_PASSWORD"],
  ] as const)("preserves %s's native injected %s variable without reading its value", async (type, id, key) => {
    const state = fixture();
    Object.assign(state.tree[0].environments[0], {
      [type === "application" ? "applications" : type]: [{ [`${type}Id`]: id }],
    });
    const source = `COPY=\${{${key}}}`;

    expect(await prepareReferenceEnvironment(state.request, type, id, source)).toBe(source);
    expect(state.calls.map(({ path }) => path)).toEqual(["project.all", "environment.one?environmentId=env-owned"]);
  });

  it("does not accept another engine's native injected keys", async () => {
    const state = fixture();
    await expect(prepareReferenceEnvironment(state.request, "postgres", "db-1", "COPY=${{MYSQL_PASSWORD}}"))
      .rejects.toThrow('Unknown variable "service.MYSQL_PASSWORD"');
  });

  it.each(["mysql", "mariadb"] as const)("uses the managed root password for %s root connections", async (type) => {
    const source = "URL=${{SQL.MYSQL_URL}}\nPASSWORD=${{SQL.MYSQLPASSWORD}}";
    const state = fixture(source);
    Object.assign(state.tree[0].environments[0], { [type]: [{ [`${type}Id`]: "sql-root" }] });
    const detail = {
      name: "SQL", appName: "sql-private", databaseUser: "root", databaseName: "appdb",
      databasePassword: "unused-user-password", databaseRootPassword: "root@/password",
    };
    state.responses.set(`${type}.one?${type}Id=sql-root`, detail);

    const prepared = await prepareReferenceEnvironment(state.request, "application", "app-1", source);

    expect(variableValues(prepared)).toMatchObject({
      URL: "mysql://root:root%40%2Fpassword@sql-private:3306/appdb", PASSWORD: "root@/password",
    });
    expect(prepared).not.toContain("unused-user-password");
    state.responses.set(`${type}.one?${type}Id=sql-root`, { ...detail, databaseRootPassword: null });
    await expect(prepareReferenceEnvironment(state.request, "application", "app-1", source))
      .rejects.toThrow("credentials are unavailable");
  });

  it("rejects a consumer absent from the user's project tree before reading target secrets", async () => {
    const state = fixture();

    await expect(prepareReferenceEnvironment(state.request, "application", "unowned-app", raw))
      .rejects.toThrow("Service not found or access denied");

    expect(state.calls.map(({ path }) => path)).toEqual(["project.all"]);
    expect(state.mutations()).toEqual([]);
  });

  it("rejects the right ID under the wrong service type before reading target secrets", async () => {
    const state = fixture();

    await expect(prepareReferenceEnvironment(state.request, "compose", "app-1", raw))
      .rejects.toThrow("Service not found or access denied");

    expect(state.calls.map(({ path }) => path)).toEqual(["project.all"]);
  });

  it("does not turn unavailable database credentials into a passwordless URL", async () => {
    const state = fixture();
    state.database.databasePassword = null;

    await expect(prepareReferenceEnvironment(state.request, "application", "app-1", raw))
      .rejects.toThrow("credentials are unavailable");

    expect(state.mutations()).toEqual([]);
  });

  it("does not require credentials from an unrelated database", async () => {
    const state = fixture();
    state.tree[0].environments[0].postgres.push({ postgresId: "unrelated-db" });
    state.responses.set("postgres.one?postgresId=unrelated-db", {
      name: "Unrelated", appName: "unrelated-5678", databasePassword: null,
    });

    const prepared = await prepareReferenceEnvironment(state.request, "application", "app-1", raw);

    expect(variableValues(prepared).PGPASSWORD).toBe("fresh:@/# password");
    expect(state.mutations()).toEqual([]);
  });

  it("does not require access to an unrelated sibling", async () => {
    const state = fixture();
    state.tree[0].environments[0].postgres.push({ postgresId: "restricted-db" });
    state.failures.set("postgres.one?postgresId=restricted-db", Object.assign(new Error("private backend body"), { status: 403 }));

    const prepared = await prepareReferenceEnvironment(state.request, "application", "app-1", raw);

    expect(variableValues(prepared).PGPASSWORD).toBe("fresh:@/# password");
  });

  it("rejects a reference to an inaccessible target without exposing the backend error", async () => {
    const state = fixture();
    state.failures.set(databasePath, Object.assign(new Error("private backend body"), { status: 403 }));

    await expect(prepareReferenceEnvironment(state.request, "application", "app-1", raw))
      .rejects.toThrow('Unknown service "Postgres"');
    expect(state.mutations()).toEqual([]);
  });

  it("redacts backend errors during save validation", async () => {
    const state = fixture();
    state.failures.set(databasePath, new Error("password=do-not-return-this"));

    await expect(prepareReferenceEnvironment(state.request, "application", "app-1", raw))
      .rejects.toThrow("Could not prepare variable references. Check your session and access to the services in this environment.");
    expect(state.mutations()).toEqual([]);
  });

  it("preserves session redirects during save validation", async () => {
    const state = fixture();
    state.failures.set("project.all", mocks.redirect);

    await expect(prepareReferenceEnvironment(state.request, "application", "app-1", raw)).rejects.toBe(mocks.redirect);
  });
});
