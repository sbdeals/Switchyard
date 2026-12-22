import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { connectDeployClient, createDeployCommand, defaultConfig, deployDirectory } from "../dist/lib.js";

const app = { applicationId: "app/1", name: "web", env: null, buildArgs: null, buildSecrets: null, createEnvFile: false };
const environment = { environmentId: "env1", name: "production", applications: [app] };
const project = { projectId: "p1", name: "demo", environments: [environment] };
const deployments = "deployment.all?applicationId=app%2F1";
const detail = "application.one?applicationId=app%2F1";
const providedPort = (port) => `PORT=${port} # Switchyard-provided PORT (managed:${port})`;

async function fixture(t, filename = "Dockerfile") {
  const path = await mkdtemp(join(tmpdir(), "cli-deploy-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  await writeFile(join(path, filename), filename === "Dockerfile" ? "FROM scratch\n" : "{}\n");
  return path;
}

function clientFor(steps) {
  const remaining = [...steps];
  return {
    async request(path, init = {}) {
      const next = remaining.shift();
      assert.ok(next, `Unexpected request: ${path}`);
      assert.equal(path, next.path);
      assert.equal(init.method ?? "GET", next.method ?? "GET");
      if (next.body) assert.deepEqual(init.body, next.body);
      if (next.error) throw next.error;
      return next.value;
    },
    async upload(id, archive) {
      const next = remaining.shift();
      assert.equal(next?.path, "upload");
      assert.equal(id, app.applicationId);
      assert.equal(Buffer.from(archive).readUInt32LE(0), 0x04034b50);
      if (next.error) throw next.error;
    },
    done() { assert.deepEqual(remaining, []); },
  };
}

function startSteps(previous = [], buildType = "dockerfile", current = app, env = providedPort(3000)) {
  return [
    { path: "project.all", value: [project] },
    { path: deployments, value: previous },
    { path: detail, value: current },
    ...(env === null ? [] : [{
      path: "application.saveEnvironment", method: "POST",
      body: {
        applicationId: app.applicationId, env, buildArgs: current.buildArgs ?? "",
        buildSecrets: current.buildSecrets ?? "", createEnvFile: current.createEnvFile ?? false,
      },
    }]),
    {
      path: "application.update", method: "POST",
      body: {
        applicationId: app.applicationId, buildType,
        ...(buildType === "dockerfile" ? { dockerfile: "Dockerfile", dockerContextPath: ".", dockerBuildStage: null } : {}),
      },
    },
    { path: "upload" },
  ];
}

const quiet = { log: () => {}, pollIntervalMs: 0, timeoutMs: 1000 };

test("deploy parses default path and all flags without changing up", async () => {
  let parsed;
  const cmd = createDeployCommand(async (path, flags) => { parsed = { path, flags }; });
  await cmd.parseAsync([], { from: "user" });
  assert.deepEqual(parsed, { path: ".", flags: {} });
  const explicit = createDeployCommand(async (path, flags) => { parsed = { path, flags }; });
  await explicit.parseAsync(["./hello", "--service", "web", "--project", "demo", "--detach", "--include-env"], { from: "user" });
  assert.deepEqual(parsed, { path: "./hello", flags: { service: "web", project: "demo", detach: true, includeEnv: true } });
});

for (const args of [["--service"], ["--project"], ["--unknown"], ["one", "two"]]) {
  test(`deploy rejects invalid arguments: ${args.join(" ")}`, async () => {
    const cmd = createDeployCommand(async () => { assert.fail("Must not deploy"); })
      .exitOverride().configureOutput({ writeErr: () => {} });
    await assert.rejects(cmd.parseAsync(args, { from: "user" }));
  });
}

test("reuse: configure, upload once, ignore old success, track new deploy, print URL", async (t) => {
  const path = await fixture(t);
  const old = { deploymentId: "old", status: "done" };
  const client = clientFor([
    ...startSteps([old], "dockerfile", app, null),
    { path: deployments, value: [old] },
    { path: deployments, value: [{ deploymentId: "new", status: "running" }, old] },
    { path: deployments, value: [{ deploymentId: "new", status: "done" }, old] },
    { path: detail, value: { ...app, domains: [{ host: "web.localhost", https: true, path: "/hello" }] } },
  ]);
  const output = [];
  await deployDirectory(path, { service: "web", project: "demo" }, client, { ...quiet, log: (s) => output.push(s) });
  client.done();
  assert.ok(output.includes("Deployment new: running"));
  assert.ok(output.includes("Deployment new: done"));
  assert.ok(output.includes("URL: https://web.localhost/hello"));
});

test("create project and application, default service basename, detach never polls", async (t) => {
  const path = await fixture(t);
  const name = path.split("/").at(-1);
  const client = clientFor([
    { path: "project.all", value: [] },
    { path: "project.create", method: "POST", body: { name: "Default" }, value: { project: { projectId: "p1" }, environment } },
    { path: "project.all", value: [{ ...project, environments: [{ ...environment, applications: [] }] }] },
    { path: "application.create", method: "POST", body: { name, appName: name, environmentId: "env1", sourceType: "drop" }, value: { ...app, name } },
    ...startSteps().slice(1),
    { path: detail, value: app },
  ]);
  const output = [];
  await deployDirectory(path, { detach: true }, client, { ...quiet, log: (s) => output.push(s) });
  client.done();
  assert.ok(output.some((s) => s.includes("No domain configured")));
});

test("explicit missing project creates only that project", async (t) => {
  const path = await fixture(t);
  const client = clientFor([
    { path: "project.all", value: [{ ...project, name: "unrelated" }] },
    { path: "project.create", method: "POST", body: { name: "selected" }, value: { project: { projectId: "p2" } } },
    { path: "project.all", value: [project, { ...project, projectId: "p2", name: "selected" }] },
    ...startSteps().slice(1),
    { path: detail, value: app },
  ]);
  await deployDirectory(path, { service: "web", project: "selected", detach: true }, client, quiet);
  client.done();
});

for (const marker of ["package.json", "requirements.txt", "pyproject.toml", "Pipfile", "go.mod"]) {
  test(`uses Nixpacks when ${marker} exists without a Dockerfile`, async (t) => {
    const path = await fixture(t, marker);
    const client = clientFor([...startSteps([], "nixpacks"), { path: detail, value: app }]);
    await deployDirectory(path, { service: "web", detach: true }, client, quiet);
    client.done();
  });
}

test("no included Dockerfile or buildpack manifest fails before any API mutation", async (t) => {
  const path = await fixture(t);
  await writeFile(join(path, ".gitignore"), "Dockerfile\n");
  const client = clientFor([]);
  await assert.rejects(deployDirectory(path, {}, client, quiet), /No Dockerfile or supported buildpack manifest/);
  client.done();
});

for (const [label, projects, flags, message] of [
  ["multiple projects", [project, { ...project, projectId: "p2", name: "other" }], {}, /--project/],
  ["duplicate project names", [project, { ...project, projectId: "p2" }], { project: "demo" }, /More than one project is named/],
  ["ambiguous environments", [{ ...project, environments: [{ ...environment, name: "dev" }, { ...environment, name: "staging" }] }], {}, /single production environment/],
  ["duplicate application names", [{ ...project, environments: [{ ...environment, applications: [app, app] }] }], { service: "web" }, /More than one application/],
]) {
  test(`rejects ${label} without mutating anything`, async (t) => {
    const path = await fixture(t);
    const client = clientFor([{ path: "project.all", value: projects }]);
    await assert.rejects(deployDirectory(path, flags, client, quiet), message);
    client.done();
  });
}

test("selects production among environments instead of the first environment", async (t) => {
  const path = await fixture(t);
  const steps = startSteps();
  steps[0].value = [{ ...project, environments: [{ environmentId: "dev", name: "dev" }, environment] }];
  const client = clientFor([...steps, { path: detail, value: app }]);
  await deployDirectory(path, { service: "web", detach: true }, client, quiet);
  client.done();
});

test("refuses upload while an earlier deployment is running", async (t) => {
  const path = await fixture(t);
  const client = clientFor(startSteps([{ deploymentId: "old", status: "running" }]).slice(0, 2));
  await assert.rejects(deployDirectory(path, { service: "web" }, client, quiet), /already has a running deployment/);
  client.done();
});

test("prepares PORT from the generated URL before upload without changing secondary domains", async (t) => {
  const path = await fixture(t);
  const current = { ...app, env: "TOKEN=keep-private\r\n", buildArgs: "MODE=prod", buildSecrets: "KEY=build-private", createEnvFile: true, domains: [
    { host: "metrics.example.test", port: 9090 },
    { host: "web.203.0.113.10.traefik.me", port: 8000 },
  ] };
  const saved = `${current.env}${providedPort(8000)}\r\n`;
  const client = clientFor([...startSteps([], "dockerfile", current, saved), { path: detail, value: current }]);
  const output = [];
  await deployDirectory(path, { service: "web", detach: true }, client, { ...quiet, log: (line) => output.push(line) });
  client.done();
  assert.ok(output.every((line) => !line.includes("private")));
});

test("synchronizes the dashboard-provided PORT to the existing route before a Nixpacks upload", async (t) => {
  const path = await fixture(t, "package.json");
  const current = { ...app, env: providedPort(3000), domains: [{ host: "web.example.test", port: 5006 }] };
  const client = clientFor([...startSteps([], "nixpacks", current, providedPort(5006)), { path: detail, value: current }]);
  await deployDirectory(path, { service: "web", detach: true }, client, quiet);
  client.done();
});

for (const [label, previous, current] of [
  ["runs", [{ deploymentId: "old", status: "done" }], {}],
  ["failed to deploy the last time", [{ deploymentId: "old", status: "error" }], { applicationStatus: "error" }],
  ["has no deployment list any more", [], { applicationStatus: "done" }],
  ["has a disabled address", [{ deploymentId: "old", status: "done" }], { domains: [{ host: "web.example.test", port: 8080, enabled: false }] }],
]) {
  test(`a deploy keeps the variables of an app without an address that ${label}`, async (t) => {
    const path = await fixture(t);
    const saved = { ...app, env: "TOKEN=keep", ...current };
    const client = clientFor([...startSteps(previous, "dockerfile", saved, null), { path: detail, value: saved }]);
    await deployDirectory(path, { service: "web", detach: true }, client, quiet);
    client.done();
  });
}

test("a deployed app gets its PORT once it has an address", async (t) => {
  const path = await fixture(t);
  const current = { ...app, env: "TOKEN=keep", applicationStatus: "done", domains: [{ host: "web.example.test", port: 8080 }] };
  const steps = startSteps([{ deploymentId: "old", status: "done" }], "dockerfile", current, `TOKEN=keep\n${providedPort(8080)}`);
  const client = clientFor([...steps, { path: detail, value: current }]);
  await deployDirectory(path, { service: "web", detach: true }, client, quiet);
  client.done();
});

for (const env of ["PORT=5006", "export PORT='5006'", "PORT=", "PORT=invalid", "PORT=${{project.PORT}}", "PORT=5006\nPORT=8000"]) {
  test(`upload preserves a user-owned ${env}`, async (t) => {
    const path = await fixture(t);
    const current = { ...app, env, domains: [{ host: "web.example.test", port: 8080 }] };
    const steps = startSteps([], "dockerfile", current, null);
    const client = clientFor([...steps, { path: detail, value: current }]);
    await deployDirectory(path, { service: "web", detach: true }, client, quiet);
    client.done();
  });
}

for (const [stage, procedure] of [
  ["read", detail], ["save", "application.saveEnvironment"], ["build update", "application.update"],
]) {
  test(`does not upload or leak env when port preparation ${stage} fails`, async (t) => {
    const path = await fixture(t);
    const steps = startSteps();
    const failed = steps.findIndex((step) => step.path === procedure);
    steps[failed].error = new Error("TOKEN=do-not-leak");
    const client = clientFor(steps.slice(0, failed + 1));
    await assert.rejects(deployDirectory(path, { service: "web", detach: true }, client, quiet), (error) => {
      assert.match(error.message, /Could not prepare application variables and build settings/);
      assert.doesNotMatch(error.message, /do-not-leak/);
      return true;
    });
    client.done();
  });
}

for (const field of ["env", "buildArgs", "buildSecrets", "createEnvFile"]) {
  test(`an omitted ${field} aborts preparation without overwriting the environment`, async (t) => {
    const path = await fixture(t);
    const incomplete = { ...app };
    delete incomplete[field];
    const client = clientFor(startSteps([], "dockerfile", incomplete).slice(0, 3));
    await assert.rejects(deployDirectory(path, { service: "web" }, client, quiet), /Could not prepare/);
    client.done();
  });
}

test("redacts a failed post-upload detail lookup and reports the accepted upload", async (t) => {
  const path = await fixture(t);
  const client = clientFor([...startSteps(), { path: detail, error: new Error("TOKEN=do-not-leak") }]);
  await assert.rejects(deployDirectory(path, { service: "web", detach: true }, client, quiet), (error) => {
    assert.match(error.message, /Upload accepted/);
    assert.doesNotMatch(error.message, /do-not-leak/);
    return true;
  });
  client.done();
});

for (const [label, status, sessionExpired] of [
  ["forbidden", 403, false], ["role denied", 401, false], ["expired session", 401, true], ["redirect", 307, false],
]) {
  test(`only a denied environment permission permits uploading with the existing PORT: ${label}`, async (t) => {
    const path = await fixture(t);
    const cfg = { ...defaultConfig(), adminEmail: "user@example.invalid", adminPassword: "fixture" };
    const steps = startSteps();
    const save = steps.findIndex((step) => step.path === "application.saveEnvironment");
    steps[save].status = status;
    if (status === 401) steps.splice(save + 1, 0, { path: detail, value: app, status: sessionExpired ? 401 : 200 });
    if (sessionExpired) steps.splice(save + 2);
    else if (status === 307) steps.splice(save + 1);
    else steps.push({ path: detail, value: app });

    t.mock.method(globalThis, "fetch", async (url, init) => {
      if (!url.includes("/api/")) return new Response("");
      if (url.endsWith("/sign-in/email")) return new Response("{}", { headers: { "set-cookie": "session=fixture" } });
      const step = steps.shift();
      assert.ok(step);
      assert.equal(init.redirect, "manual");
      assert.equal(url.split("/api/")[1], step.path === "upload" ? "application.dropDeployment" : step.path);
      if (step.body) assert.deepEqual(JSON.parse(init.body), step.body);
      const body = step.status && step.status >= 300 ? "do-not-print" : JSON.stringify(step.value ?? true);
      return new Response(body, { status: step.status ?? 200 });
    });
    const client = await connectDeployClient(cfg);
    const output = [];
    const deploy = deployDirectory(path, { service: "web", detach: true }, client, { ...quiet, log: (line) => output.push(line) });
    if (sessionExpired) await assert.rejects(deploy, /session expired/);
    else if (status === 307) await assert.rejects(deploy, /Could not prepare/);
    else {
      await deploy;
      assert.ok(output.some((line) => line.includes("denied permission to update PORT")));
    }
    assert.ok(output.every((line) => !line.includes("do-not-print")));
    assert.deepEqual(steps, []);
  });
}

for (const status of ["error", "cancelled"]) {
  test(`reports ${status} from the new deployment`, async (t) => {
    const path = await fixture(t);
    const client = clientFor([...startSteps(), { path: deployments, value: [{ deploymentId: "new", status, errorMessage: "build failed" }] }]);
    await assert.rejects(deployDirectory(path, { service: "web" }, client, quiet), /Deployment new failed.*build failed/);
    client.done();
  });
}

test("never retries an upload with an uncertain result", async (t) => {
  const path = await fixture(t);
  const steps = startSteps();
  steps.at(-1).error = new Error("Upload timed out");
  const client = clientFor(steps);
  await assert.rejects(deployDirectory(path, { service: "web" }, client, quiet), /Upload timed out/);
  client.done();
});

test("times out if only a stale successful deployment is returned", async (t) => {
  const path = await fixture(t);
  const old = { deploymentId: "old", status: "done" };
  const client = clientFor([...startSteps([old], "dockerfile", app, null), { path: deployments, value: [old] }]);
  await assert.rejects(deployDirectory(path, { service: "web" }, client, { ...quiet, timeoutMs: 0 }), /Timed out waiting for deployment to start/);
  client.done();
});

test("does not claim another concurrent deployment as its own", async (t) => {
  const path = await fixture(t);
  const client = clientFor([...startSteps(), { path: deployments, value: [
    { deploymentId: "first", status: "done" }, { deploymentId: "second", status: "running" },
  ] }]);
  await assert.rejects(deployDirectory(path, { service: "web" }, client, quiet), /Multiple deployments appeared/);
  client.done();
});

test("missing credentials fails without making requests", async (t) => {
  t.mock.method(globalThis, "fetch", async () => assert.fail("No request expected"));
  await assert.rejects(connectDeployClient(defaultConfig()), /Not logged in/);
});

test("unreachable platform and rejected sign-in have clear errors", async (t) => {
  const cfg = { ...defaultConfig(), adminEmail: "test@example.invalid", adminPassword: "fixture-only" };
  const mock = t.mock.method(globalThis, "fetch", async () => { throw new Error("ECONNREFUSED"); });
  await assert.rejects(connectDeployClient(cfg), /Platform not running/);
  let count = 0;
  mock.mock.mockImplementation(async () => new Response("", { status: count++ === 0 ? 200 : 401 }));
  await assert.rejects(connectDeployClient(cfg), /Not logged in/);
});

test("client reuses configured local auth and reports expired session", async (t) => {
  const cfg = { ...defaultConfig(), dokployPort: 3007, adminEmail: "test@example.invalid", adminPassword: "fixture-only" };
  let count = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.ok(url.startsWith("http://localhost:3007"));
    if (count++ === 0) return new Response("");
    if (url.endsWith("/sign-in/email")) {
      assert.equal(init.headers.Origin, "http://localhost:3007");
      assert.deepEqual(JSON.parse(init.body), { email: cfg.adminEmail, password: cfg.adminPassword });
      return new Response("{}", { headers: { "set-cookie": "session=fixture; HttpOnly" } });
    }
    assert.equal(init.headers.Cookie, "session=fixture");
    assert.equal(init.redirect, "manual");
    return new Response("unauthorized", { status: 401 });
  });
  const client = await connectDeployClient(cfg);
  await assert.rejects(client.request("project.all"), /session expired/);
});

async function writeLink(directory, applicationId = app.applicationId) {
  await mkdir(join(directory, ".switchyard"), { recursive: true });
  await writeFile(join(directory, ".switchyard/link.json"), JSON.stringify({ projectId: "p1", environmentId: "env1", applicationId }));
}

test("deploy uses linked IDs across project/service renames and multiple environments", async (t) => {
  const directory = await fixture(t);
  const source = await fixture(t);
  await writeLink(directory);
  const steps = startSteps();
  steps[0].value = [
    { ...project, name: "renamed-project", environments: [
      { ...environment, environmentId: "other", applications: [] },
      { ...environment, name: "staging", applications: [{ ...app, name: "renamed-service" }] },
    ] },
    { ...project, projectId: "p2", name: "other" },
  ];
  const client = clientFor([...steps, { path: detail, value: app }]);
  const output = [];
  await deployDirectory(source, { detach: true }, client, { ...quiet, directory, log: (s) => output.push(s) });
  client.done();
  assert.ok(output.some((s) => s.includes("renamed-project/staging/renamed-service")));
});

test("--service overrides the linked application within its environment", async (t) => {
  const path = await fixture(t);
  await writeLink(path, "other");
  const steps = startSteps();
  steps[0].value = [
    { ...project, projectId: "p2", environments: [{ ...environment, environmentId: "elsewhere", applications: [{ ...app, applicationId: "elsewhere" }] }] },
    { ...project, environments: [{ ...environment, environmentId: "dev", name: "dev", applications: [{ ...app, applicationId: "dev-app" }] }, environment] },
  ];
  const client = clientFor([...steps, { path: detail, value: app }]);
  await deployDirectory(path, { service: "web", detach: true }, client, { ...quiet, directory: path });
  client.done();
});

test("missing --service override creates only in the linked environment", async (t) => {
  const path = await fixture(t);
  await writeLink(path);
  const client = clientFor([
    { path: "project.all", value: [{ ...project, environments: [
      { ...environment, environmentId: "dev", name: "dev", applications: [{ ...app, name: "worker" }] }, environment,
    ] }] },
    { path: "application.create", method: "POST", body: { name: "worker", appName: "worker", environmentId: "env1", sourceType: "drop" }, value: { ...app, name: "worker" } },
    ...startSteps().slice(1),
    { path: detail, value: app },
  ]);
  await deployDirectory(path, { service: "worker", detach: true }, client, { ...quiet, directory: path });
  client.done();
});

test("--project bypasses even an invalid link and retains directory-name defaults", async (t) => {
  const path = await fixture(t);
  await writeLink(path);
  await writeFile(join(path, ".switchyard/link.json"), "invalid");
  const name = path.split("/").at(-1);
  const steps = startSteps();
  steps[0].value = [{ ...project, environments: [{ ...environment, applications: [{ ...app, name }] }] }];
  const client = clientFor([...steps, { path: detail, value: app }]);
  await deployDirectory(path, { project: "demo", detach: true }, client, { ...quiet, directory: path });
  client.done();
});

test("stale linked targets fail before any mutation even if a name matches", async (t) => {
  const path = await fixture(t);
  await writeLink(path);
  for (const projects of [[], [{ ...project, environments: [] }], [{ ...project, environments: [{ ...environment, applications: [{ ...app, applicationId: "replacement" }] }] }]]) {
    const client = clientFor([{ path: "project.all", value: projects }]);
    await assert.rejects(deployDirectory(path, { detach: true }, client, { ...quiet, directory: path }), /Run `switchyard link` again/);
    client.done();
  }
});

test("deploy reports excluded env paths and --include-env passes them to the ZIP", async (t) => {
  const path = await fixture(t);
  await writeFile(join(path, ".env"), "FIXTURE=do-not-print\n");
  for (const includeEnv of [false, true]) {
    const client = clientFor([...startSteps(), { path: detail, value: app }]);
    const upload = client.upload;
    client.upload = async (id, archive) => {
      // ZIP stores file names verbatim in its central directory.
      assert.equal(Buffer.from(archive).includes(Buffer.from(".env")), includeEnv);
      await upload(id, archive);
    };
    const output = [];
    await deployDirectory(path, { service: "web", detach: true, includeEnv }, client, { ...quiet, directory: path, log: (s) => output.push(s) });
    client.done();
    assert.equal(output.some((s) => s.includes("Excluded env files: .env")), !includeEnv);
    assert.ok(output.every((s) => !s.includes("do-not-print")));
  }
});
