import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { connectDeployClient, createDeployCommand, defaultConfig, deployDirectory, DokployAuthError } from "../dist/lib.js";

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
  const requested = [];
  return {
    async request(path, init = {}) {
      requested.push(path);
      const next = remaining.shift();
      assert.ok(next, `Unexpected request: ${path}`);
      assert.equal(path, next.path);
      assert.equal(init.method ?? "GET", next.method ?? "GET");
      if (next.body) assert.deepEqual(init.body, next.body);
      if (next.error) throw next.error;
      return next.value;
    },
    async upload(id, archive) {
      requested.push("upload");
      const next = remaining.shift();
      assert.equal(next?.path, "upload");
      assert.equal(id, app.applicationId);
      assert.equal(Buffer.from(archive).readUInt32LE(0), 0x04034b50);
      if (next.error) throw next.error;
    },
    done() {
      assert.deepEqual(requested, steps.map(({ path }) => path));
      assert.deepEqual(remaining, []);
    },
  };
}

function startSteps(previous = [], buildType = "dockerfile", current = app, env = providedPort(3000)) {
  return [
    { path: "project.all", value: [project] },
    { path: detail, value: app },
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

function domainSteps() {
  return [
    { path: "domain.generateDomain", method: "POST", body: { appName: app.name }, value: "web.203.0.113.10.traefik.me" },
    { path: "domain.create", method: "POST", body: { applicationId: app.applicationId, host: "web.203.0.113.10.traefik.me", port: 3000, https: true, certificateType: "none" } },
  ];
}

const domains = [{ host: "web.203.0.113.10.traefik.me", port: 3000, https: true }];
const quiet = { log: () => {}, pollIntervalMs: 0, timeoutMs: 1000 };

test("deploy parses default path and all flags without changing up", async () => {
  let parsed;
  const cmd = createDeployCommand(async (path, flags) => { parsed = { path, flags }; });
  await cmd.parseAsync([], { from: "user" });
  assert.deepEqual(parsed, { path: ".", flags: {} });
  const explicit = createDeployCommand(async (path, flags) => { parsed = { path, flags }; });
  await explicit.parseAsync(["./hello", "--service", "web", "--project", "demo", "--detach", "--include-env", "--domain", "--builder", "nixpacks"], { from: "user" });
  assert.deepEqual(parsed, { path: "./hello", flags: { service: "web", project: "demo", detach: true, includeEnv: true, domain: true, builder: "nixpacks" } });
  const noDomain = createDeployCommand(async (path, flags) => { parsed = { path, flags }; });
  await noDomain.parseAsync(["--no-domain", "--detach"], { from: "user" });
  assert.deepEqual(parsed, { path: ".", flags: { domain: false, detach: true } });
});

for (const args of [["--service"], ["--project"], ["--builder"], ["--builder", "invalid"], ["--unknown"], ["one", "two"]]) {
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
    { path: "deployment.readLogs?deploymentId=new&tail=10000", value: "Building image\n" },
    { path: deployments, value: [{ deploymentId: "new", status: "done" }, old] },
    { path: "deployment.readLogs?deploymentId=new&tail=10000", value: "Building image\nBuild complete\n" },
    { path: detail, value: { ...app, domains: [{ host: "web.localhost", https: true, path: "/hello" }] } },
  ]);
  const output = [];
  await deployDirectory(path, { service: "web", project: "demo" }, client, { ...quiet, log: (s) => output.push(s) });
  client.done();
  assert.ok(output.includes("Deployment new: running"));
  assert.ok(output.includes("Deployment new: done"));
  assert.ok(output.includes("URL: https://web.localhost/hello"));
  assert.equal(output.filter((line) => line === "Building image").length, 1);
  assert.ok(output.includes("Build complete"));
  assert.ok(output.includes("Builder: dockerfile (auto-detected)."));
});

test("create project and application, default service basename, detach never polls", async (t) => {
  const path = await fixture(t);
  const name = basename(path);
  const client = clientFor([
    { path: "project.all", value: [] },
    { path: "project.create", method: "POST", body: { name: "Default" }, value: { project: { projectId: "p1" }, environment } },
    { path: "project.all", value: [{ ...project, environments: [{ ...environment, applications: [] }] }] },
    { path: "application.create", method: "POST", body: { name, appName: name, environmentId: "env1", sourceType: "drop" }, value: { ...app, name, buildType: "nixpacks" } },
    ...startSteps().slice(2, -1),
    ...domainSteps(),
    { path: "upload" },
    { path: detail, value: { ...app, domains } },
  ]);
  const output = [];
  await deployDirectory(path, { detach: true }, client, { ...quiet, log: (s) => output.push(s) });
  client.done();
  assert.ok(output.includes("URL: https://web.203.0.113.10.traefik.me"));
});

test("a new app's PORT and URL use the port its Dockerfile exposes", async (t) => {
  const path = await fixture(t);
  await writeFile(join(path, "Dockerfile"), "FROM node:22 AS build\nEXPOSE 9229\nFROM nginx:alpine\nEXPOSE 8123/tcp\n");
  const steps = startSteps([], "dockerfile", app, providedPort(8123)).slice(2, -1);
  const [generate, create] = domainSteps();
  const client = clientFor([
    { path: "project.all", value: [{ ...project, environments: [{ ...environment, applications: [] }] }] },
    { path: "application.create", method: "POST", value: app },
    ...steps,
    generate, { ...create, body: { ...create.body, port: 8123 } },
    { path: "upload" },
    { path: detail, value: { ...app, env: providedPort(8123), domains } },
  ]);
  await deployDirectory(path, { service: "web", detach: true }, client, quiet);
  client.done();
});

test("a new app whose first deployment fails has its URL once a deployment succeeds", async (t) => {
  const path = await fixture(t);
  const failed = { deploymentId: "first", status: "error" };
  const first = clientFor([
    { path: "project.all", value: [{ ...project, environments: [{ ...environment, applications: [] }] }] },
    { path: "application.create", method: "POST", value: app },
    ...startSteps().slice(2, -1),
    ...domainSteps(),
    { path: "upload" },
    { path: deployments, value: [failed] },
    { path: "deployment.readLogs?deploymentId=first&tail=10000", value: "" },
  ]);
  await assert.rejects(deployDirectory(path, { service: "web" }, first, quiet), /Deployment first failed/);
  first.done();
  const current = { ...app, env: providedPort(3000), domains };
  const second = clientFor([
    ...startSteps([failed], "dockerfile", current, null),
    { path: deployments, value: [{ deploymentId: "second", status: "done" }, failed] },
    { path: "deployment.readLogs?deploymentId=second&tail=10000", value: "" },
    { path: detail, value: current },
  ]);
  const output = [];
  await deployDirectory(path, { service: "web" }, second, { ...quiet, log: (line) => output.push(line) });
  second.done();
  assert.ok(output.includes("URL: https://web.203.0.113.10.traefik.me"));
});

test("a new app's URL is requested again after the upload if that failed before it", async (t) => {
  const path = await fixture(t);
  const [generate, create] = domainSteps();
  const client = clientFor([
    { path: "project.all", value: [{ ...project, environments: [{ ...environment, applications: [] }] }] },
    { path: "application.create", method: "POST", value: app },
    ...startSteps().slice(2, -1),
    generate, { ...create, error: new Error("Unavailable") },
    { path: "upload" },
    { path: detail, value: app },
    generate, create,
  ]);
  const output = [];
  await deployDirectory(path, { service: "web", detach: true }, client, { ...quiet, log: (line) => output.push(line) });
  client.done();
  const url = output.indexOf("URL: https://web.203.0.113.10.traefik.me");
  assert.match(output[url + 1], /^This address is public: .*--no-domain/);
});

test("a Dockerfile's port is ignored when another builder or Dockerfile path is in use", async (t) => {
  const path = await fixture(t);
  await writeFile(join(path, "Dockerfile"), "FROM nginx:alpine\nEXPOSE 8123\n");
  for (const saved of [
    { buildType: "nixpacks" },
    { buildType: "dockerfile", dockerfile: "docker/Dockerfile" },
    { buildType: "dockerfile", dockerfile: "Dockerfile", dockerBuildStage: "build" },
  ]) {
    const steps = startSteps().filter((step) => step.path !== "application.update");
    steps[1].value = { ...app, ...saved };
    const client = clientFor([...steps, { path: detail, value: app }]);
    await deployDirectory(path, { service: "web", detach: true }, client, quiet);
    client.done();
  }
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

for (const buildType of ["nixpacks", "dockerfile", "railpack", "heroku_buildpacks", "paketo_buildpacks"]) {
  test(`preserves existing ${buildType} choice when the upload contains a root Dockerfile`, async (t) => {
    const path = await fixture(t);
    const client = clientFor([
      // A stale summary must not override the current Build-tab choice.
      { path: "project.all", value: [{ ...project, environments: [{ ...environment, applications: [{ ...app, buildType: "nixpacks" }] }] }] },
      { path: detail, value: { ...app, buildType, dockerfile: "custom/Dockerfile", dockerContextPath: "custom", dockerBuildStage: "release" } },
      { path: deployments, value: [] },
      // The app's variables gain PORT, its builder is left alone.
      ...startSteps([], buildType, app).slice(3, 5),
      { path: "upload" },
      { path: detail, value: app },
    ]);
    const output = [];
    await deployDirectory(path, { service: "web", detach: true }, client, { ...quiet, log: (s) => output.push(s) });
    client.done();
    assert.ok(output.includes(`Builder: ${buildType} (preserved).`));
    assert.equal(output.some((line) => line.includes("use the Dockerfile") && line.includes("--builder dockerfile")), buildType !== "dockerfile");
  });
}

test("an explicit CLI builder takes precedence over Dockerfile detection and the stored builder", async (t) => {
  const path = await fixture(t);
  const steps = startSteps([], "nixpacks");
  steps[1].value = { ...app, buildType: "dockerfile" };
  const client = clientFor([...steps, { path: detail, value: app }]);
  const output = [];
  await deployDirectory(path, { service: "web", detach: true, builder: "nixpacks" }, client, { ...quiet, log: (s) => output.push(s) });
  client.done();
  assert.ok(output.includes("Builder: nixpacks (chosen)."));
  assert.ok(output.every((line) => !line.includes("--builder dockerfile")));
});

test("explicit Dockerfile switches from Nixpacks with root Dockerfile settings", async (t) => {
  const path = await fixture(t);
  const steps = startSteps();
  steps[1].value = { ...app, buildType: "nixpacks" };
  const client = clientFor([...steps, { path: detail, value: app }]);
  await deployDirectory(path, { service: "web", detach: true, builder: "dockerfile" }, client, quiet);
  client.done();
});

test("reselecting Dockerfile preserves its saved custom paths and stage", async (t) => {
  const path = await fixture(t);
  const steps = startSteps();
  steps[1].value = { ...app, buildType: "dockerfile", dockerfile: "custom/Dockerfile", dockerContextPath: "custom", dockerBuildStage: "release" };
  steps.find((step) => step.path === "application.update").body = { applicationId: app.applicationId, buildType: "dockerfile" };
  const client = clientFor([...steps, { path: detail, value: app }]);
  await deployDirectory(path, { service: "web", detach: true, builder: "dockerfile" }, client, quiet);
  client.done();
});

test("a plain website gets the static builder and nginx's port 80 automatically", async (t) => {
  const path = await fixture(t, "index.html");
  await mkdir(join(path, "assets"));
  for (const file of ["site.css", "script.js", "helpers.mjs", "logo.SVG", "photo.jpeg", "font.woff2", "intro.webm"]) {
    await writeFile(join(path, "assets", file), "asset");
  }
  const [generated, created] = domainSteps();
  const client = clientFor([
    { path: "project.all", value: [{ ...project, environments: [{ ...environment, applications: [] }] }] },
    { path: "application.create", method: "POST", value: app },
    ...startSteps([], "static", app, providedPort(80)).slice(2, -1),
    generated, { ...created, body: { ...created.body, port: 80 } },
    { path: "upload" },
    { path: detail, value: { ...app, domains } },
  ]);
  const output = [];
  await deployDirectory(path, { service: "web", detach: true }, client, { ...quiet, log: (line) => output.push(line) });
  client.done();
  assert.ok(output.includes("Builder: static (auto-detected)."));
  assert.match(output.join("\n"), /serves every packed file.*public/);
  assert.ok(output.every((line) => !/ port \d/.test(line)));
});

test("--check runs without a valid login, config or link and reports only local archive metadata", async t => {
  const path = await fixture(t, "index.html");
  const config = join(path, "config.json");
  await mkdir(join(path, ".switchyard"));
  for (const file of [config, config + ".session.json", config + ".mcp-grants.json",
    join(path, ".switchyard", "link.json"), join(path, ".env.canary")]) {
    await writeFile(file, "malformed-private-canary");
  }
  await mkdir(join(path, "devices"), { mode: 0o700 });
  await writeFile(join(path, "devices", "a".repeat(64) + ".json"), "private-canary");
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [cli, "deploy", ".", "--check", "--domain"], {
    cwd: path, timeout: 30_000, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, SWITCHYARD_CONFIG: config },
  });
  assert.doesNotMatch(stdout + stderr, /canary/);
  assert.match(stdout, /Packed 1 files? \(\d+ bytes\)/);
  assert.match(stdout, /3 source bytes.*Excluded 1 env files?.*skipped 0 symbolic links/);
  assert.match(stdout, /static.*port: 80/);
  assert.match(stdout, /Existing apps keep their builder/);
  assert.match(stdout, /serves every packed file/);
  assert.match(stdout, /Nothing uploaded/);
});

test("local checks use the packed builder precedence, Dockerfile port and explicit choices without API calls", async t => {
  const path = await fixture(t, "index.html");
  const client = clientFor([]);
  const check = async (flags = {}) => {
    const output = [];
    await deployDirectory(path, { check: true, ...flags }, client, { ...quiet, log: line => output.push(line) });
    return output.join("\n");
  };
  await writeFile(join(path, "package.json"), "{}");
  assert.match(await check(), /nixpacks.*port: 3000/);
  await writeFile(join(path, "Dockerfile"), "FROM scratch\nEXPOSE 8091\n");
  assert.match(await check(), /dockerfile.*port: 8091/);
  assert.match(await check({ builder: "static" }), /static.*port: 80/);
  assert.match(await check({ builder: "railpack" }), /railpack.*port: 3000/);
  await writeFile(join(path, ".gitignore"), ".gitignore\nDockerfile\npackage.json\n");
  assert.match(await check(), /static.*port: 80/);
  await writeFile(join(path, ".env"), "CANARY=private");
  assert.match(await check(), /static.*port: 80/);
  await assert.rejects(check({ includeEnv: true }), /--builder static/);
  client.done();
});

test("static detection requires a packed root index and rejects hidden paths, settings and mixed folders", async t => {
  const path = await fixture(t, "index.html");
  const client = clientFor([]);
  for (const name of [".env.example", ".hidden.js", "data.json", "settings.json.js", "vite.config.js", "config.mjs",
    "ENV.js", "secrets.js", "config (copy).js", "db.sqlite", "notes.md", "app.js.map", "keys.pem", "app.py"]) {
    const file = join(path, name);
    await writeFile(file, "private-canary");
    await assert.rejects(deployDirectory(path, { service: "web" }, client, quiet), /--builder static/, name);
    await rm(file);
  }
  await mkdir(join(path, ".internal"));
  await writeFile(join(path, ".internal", "public.css"), "private");
  await assert.rejects(deployDirectory(path, { check: true }, client, quiet), /--builder static/);
  const nested = await fixture(t, "style.css");
  await mkdir(join(nested, "site"));
  await writeFile(join(nested, "site", "index.html"), "<p>Hello</p>");
  await assert.rejects(deployDirectory(nested, { check: true }, client, quiet), /root index.html/);
  client.done();
});

test("automatic static hosting preserves a matching builder and refuses to change another without consent", async t => {
  const path = await fixture(t, "index.html");
  for (const buildType of ["nixpacks", "dockerfile", undefined]) {
    const client = clientFor([
      { path: "project.all", value: [project] },
      { path: detail, value: { ...app, buildType } },
    ]);
    await assert.rejects(deployDirectory(path, { service: "web", detach: true }, client, quiet), /--builder static/);
    client.done();
  }
  const existing = { ...app, buildType: "static" };
  const changed = clientFor([
    { path: "project.all", value: [project] },
    { path: detail, value: existing },
    { path: deployments, value: [] },
    { path: detail, value: { ...app, buildType: "dockerfile" } },
  ]);
  await assert.rejects(deployDirectory(path, { service: "web", detach: true }, changed, quiet), /build settings/);
  changed.done();
  const steps = startSteps([], "static", existing, providedPort(80)).filter(step => step.path !== "application.update");
  steps[1].value = existing;
  const client = clientFor([...steps, { path: detail, value: existing }]);
  const output = [];
  await deployDirectory(path, { service: "web", detach: true }, client, { ...quiet, log: line => output.push(line) });
  client.done();
  assert.ok(output.includes("Builder: static (preserved)."));
});

for (const [marker, buildType] of [["package.json", "nixpacks"], ["Dockerfile", "dockerfile"]]) {
  for (const changed of [false, true]) {
    test(`a ${changed ? "refreshed" : "saved"} static builder cannot publish a folder containing ${marker} implicitly`, async t => {
      const path = await fixture(t, marker);
      await writeFile(join(path, "index.html"), "<p>Hello</p>");
      if (changed) await writeFile(join(path, "private.json"), "private-canary");
      const client = clientFor([
        { path: "project.all", value: [project] },
        ...(changed ? [
          { path: detail, value: { ...app, buildType } },
          { path: deployments, value: [] },
        ] : []),
        { path: detail, value: { ...app, buildType: "static" } },
      ]);
      await assert.rejects(deployDirectory(path, { service: "web", detach: true }, client, quiet),
        /serves every packed file.*--builder static/);
      client.done(); // No writes, environment changes or upload.
    });
  }
}

test("explicit static permits a reviewed mixed directory and overrides the saved builder", async t => {
  const path = await fixture(t, "index.html");
  await writeFile(join(path, "public.json"), "{}");
  const steps = startSteps([], "static", app, providedPort(80));
  steps[1].value = { ...app, buildType: "nixpacks" };
  const client = clientFor([...steps, { path: detail, value: app }]);
  const output = [];
  await deployDirectory(path, { service: "web", builder: "static", detach: true }, client, { ...quiet, log: line => output.push(line) });
  client.done();
  assert.ok(output.includes("Builder: static (chosen)."));
  assert.match(output.join("\n"), /serves every packed file/);
});

test("explicit static authorizes a reviewed source folder on an existing static app", async t => {
  const path = await fixture(t, "Dockerfile");
  await writeFile(join(path, "index.html"), "<p>Hello</p>");
  const existing = { ...app, buildType: "static" };
  const steps = startSteps([], "static", existing, providedPort(80));
  steps[1].value = existing;
  const client = clientFor([...steps, { path: detail, value: existing }]);
  await deployDirectory(path, { service: "web", builder: "static", detach: true }, client, quiet);
  client.done();
});

test("invalid direct builder input fails before packing or API calls", async () => {
  const client = clientFor([]);
  await assert.rejects(deployDirectory("missing", { builder: "unrecognized" }, client, quiet), /Unknown builder/);
  client.done();
});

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

for (const status of ["running", "queued"]) {
  test(`refuses upload while an earlier deployment is ${status}`, async (t) => {
    const path = await fixture(t);
    const client = clientFor(startSteps([{ deploymentId: "old", status }]).slice(0, 3));
    await assert.rejects(deployDirectory(path, { service: "web" }, client, quiet), new RegExp(`already has a ${status} deployment`));
    client.done();
  });
}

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
  ["got its PORT before", [{ deploymentId: "old", status: "done" }], { env: providedPort(3000) }],
]) {
  test(`a deploy keeps the variables of an app without an address that ${label}`, async (t) => {
    const path = await fixture(t);
    await writeFile(join(path, "Dockerfile"), "FROM scratch\nEXPOSE 8123\n");
    const saved = { ...app, env: "TOKEN=keep", ...current };
    const client = clientFor([...startSteps(previous, "dockerfile", saved, null), { path: detail, value: saved }]);
    await deployDirectory(path, { service: "web", detach: true }, client, quiet);
    client.done();
  });
}

test("a deployed app gets its PORT once it has an address", async (t) => {
  const path = await fixture(t);
  const previous = [{ deploymentId: "old", status: "done" }];
  const current = { ...app, env: "TOKEN=keep", applicationStatus: "done" };
  const routed = { ...current, domains: [{ host: "web.example.test", port: 8080 }] };
  const added = clientFor([...startSteps(previous, "dockerfile", routed, `TOKEN=keep\n${providedPort(8080)}`), { path: detail, value: routed }]);
  await deployDirectory(path, { service: "web", detach: true }, added, quiet);
  added.done();
  const requested = clientFor([...startSteps(previous, "dockerfile", current, `TOKEN=keep\n${providedPort(3000)}`), { path: detail, value: current }, ...domainSteps()]);
  await deployDirectory(path, { service: "web", detach: true, domain: true }, requested, quiet);
  requested.done();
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
    const client = clientFor(startSteps([], "dockerfile", incomplete).slice(0, 4));
    await assert.rejects(deployDirectory(path, { service: "web" }, client, quiet), /Could not prepare/);
    client.done();
  });
}

test("redacts a failed post-upload detail lookup and reports the accepted upload", async (t) => {
  const path = await fixture(t);
  const client = clientFor([...startSteps(), { path: detail, error: new Error("TOKEN=do-not-leak") }]);
  const output = [];
  // Upload acceptance is final; a failed URL lookup is reported without failing the deploy.
  await deployDirectory(path, { service: "web", detach: true }, client, { ...quiet, log: (line) => output.push(line) });
  assert.ok(output.some((line) => line.includes("Upload accepted")));
  assert.ok(output.some((line) => line.includes("Could not verify the application's domain")));
  assert.ok(output.every((line) => !line.includes("do-not-leak")));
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
    // The client renews a rejected session once and retries. A renewed session that
    // succeeds is an expired session; a second 401 is a missing role permission.
    if (status === 401 && sessionExpired) steps.splice(save + 1, 0, { path: "application.saveEnvironment" });
    if (status === 401 && !sessionExpired) steps.splice(save + 1, 0, { path: "application.saveEnvironment", status: 401 }, { path: detail, value: app });
    if (status === 307) steps.splice(save + 1);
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
    const configDir = await mkdtemp(join(tmpdir(), "cli-deploy-perm-"));
    t.after(() => rm(configDir, { recursive: true, force: true }));
    const client = await connectDeployClient(cfg, join(configDir, "config.json"));
    const output = [];
    const deploy = deployDirectory(path, { service: "web", detach: true }, client, { ...quiet, log: (line) => output.push(line) });
    if (status === 307) await assert.rejects(deploy, /Could not prepare/);
    else if (status === 401 && !sessionExpired) {
      // A 401 that survives session renewal is treated as an auth failure by the
      // session client, so the deploy stops with a clear message before upload.
      await assert.rejects(deploy, /rejected the renewed session/);
      steps.splice(0);
    } else {
      await deploy;
      const denied = output.some((line) => line.includes("denied permission to update PORT"));
      assert.equal(denied, !sessionExpired);
    }
    assert.ok(output.every((line) => !line.includes("do-not-print")));
    assert.deepEqual(steps, []);
  });
}

for (const status of ["error", "cancelled"]) {
  test(`reports ${status} from the new deployment`, async (t) => {
    const path = await fixture(t);
    const client = clientFor([...startSteps(),
      { path: deployments, value: [{ deploymentId: "new", status, errorMessage: "build failed" }] },
      { path: "deployment.readLogs?deploymentId=new&tail=10000", value: "Build failed\n" },
    ]);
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
  const path = await fixture(t);
  t.mock.method(globalThis, "fetch", async () => assert.fail("No request expected"));
  await assert.rejects(connectDeployClient(defaultConfig(), join(path, "config.json")), /Not logged in/);
});

test("unreachable platform and rejected sign-in have clear errors", async (t) => {
  const path = await fixture(t);
  const cfg = { ...defaultConfig(), adminEmail: "test@example.invalid", adminPassword: "fixture-only" };
  const mock = t.mock.method(globalThis, "fetch", async () => { throw new Error("ECONNREFUSED"); });
  await assert.rejects(connectDeployClient(cfg, join(path, "config.json")), /Cannot reach Dokploy/);
  mock.mock.mockImplementation(async () => new Response("", { status: 401 }));
  await assert.rejects(connectDeployClient(cfg, join(path, "config.json")), /Not logged in/);
});

test("client uses configured local auth and renews a rejected session only once", async (t) => {
  const path = await fixture(t);
  const cfg = { ...defaultConfig(), dokployPort: 3007, adminEmail: "test@example.invalid", adminPassword: "fixture-only" };
  let signins = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.ok(url.startsWith("http://localhost:3007"));
    if (url.endsWith("/sign-in/email")) {
      signins++;
      assert.equal(init.headers.Origin, "http://localhost:3007");
      assert.deepEqual(JSON.parse(init.body), { email: cfg.adminEmail, password: cfg.adminPassword });
      return new Response("{}", { headers: { "set-cookie": "session=fixture; HttpOnly" } });
    }
    assert.equal(init.headers.Cookie, "session=fixture");
    assert.equal(init.redirect, "manual");
    return new Response("unauthorized", { status: 401 });
  });
  const client = await connectDeployClient(cfg, join(path, "config.json"));
  await assert.rejects(client.request("project.all"), /rejected the renewed session/);
  assert.equal(signins, 2);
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
    ...startSteps().slice(2, -1),
    ...domainSteps(),
    { path: "upload" },
    { path: detail, value: { ...app, domains } },
  ]);
  await deployDirectory(path, { service: "worker", detach: true }, client, { ...quiet, directory: path });
  client.done();
});

test("--project bypasses even an invalid link and retains directory-name defaults", async (t) => {
  const path = await fixture(t);
  await writeLink(path);
  await writeFile(join(path, ".switchyard/link.json"), "invalid");
  const name = basename(path);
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

test("redeploying an existing private app leaves it private by default and with --no-domain", async (t) => {
  const path = await fixture(t);
  for (const domain of [undefined, false]) {
    const client = clientFor([...startSteps(), { path: detail, value: app }]);
    const output = [];
    await deployDirectory(path, { service: "web", domain, detach: true }, client, { ...quiet, log: (line) => output.push(line) });
    client.done();
    assert.ok(output.includes("Upload accepted; deployment queued."));
    assert.ok(output.some((line) => line.includes("No domain configured")));
  }
});

const done = { deploymentId: "old", status: "done" };
const notes = (port) => ({
  guess: /^No port was found in the Dockerfile, so port 3000 is a guess\./,
  other: new RegExp(`^The Dockerfile names port 8123, but the address uses port ${port}\\. .* change its port to 8123 `),
  static: new RegExp(`^A static site uses port 80, but the address uses port ${port}\\. .* change its port to 80 `),
});
for (const [label, expected, { dockerfile = "FROM nginx:alpine\n", builder, previous = [], env = "", port = 3000, saved = {} }] of [
  ["no EXPOSE line", "guess", {}],
  ["no EXPOSE line, after a failed deployment", "guess", { env: providedPort(3000), previous: [{ ...done, status: "error" }] }],
  ["no EXPOSE line, but a deployment has worked", undefined, { env: providedPort(3000), previous: [done], saved: { buildType: "dockerfile" } }],
  ["no EXPOSE line, but the user's PORT", undefined, { env: "PORT=3000" }],
  ["no EXPOSE line, but a port chosen for the URL", undefined, { port: 80 }],
  ["an EXPOSE line for the URL's port", undefined, { dockerfile: "FROM nginx:alpine\nEXPOSE 3000\n" }],
  ["an EXPOSE line added later", "other", { dockerfile: "FROM nginx:alpine\nEXPOSE 8123\n", env: providedPort(3000), previous: [done], saved: { buildType: "dockerfile" } }],
  ["another EXPOSE line than the one for the URL's port", "other", { dockerfile: "FROM nginx:alpine\nEXPOSE 8123\n", env: providedPort(8080), port: 8080, previous: [done], saved: { buildType: "dockerfile" } }],
  ["an EXPOSE line, but the user's PORT", undefined, { dockerfile: "FROM nginx:alpine\nEXPOSE 8123\n", env: "PORT=8080", port: 8080 }],
  ["an EXPOSE line, once the Dockerfile is chosen", "other", { dockerfile: "FROM nginx:alpine\nEXPOSE 8123\n", builder: "dockerfile", env: providedPort(3000), previous: [done], saved: { buildType: "nixpacks" } }],
  ["no EXPOSE line, once the Dockerfile is chosen", "guess", { builder: "dockerfile", env: providedPort(3000), previous: [done], saved: { buildType: "nixpacks" } }],
  ["another builder", undefined, { dockerfile: "FROM nginx:alpine\nEXPOSE 8123\n", builder: "nixpacks" }],
  ["another Dockerfile", undefined, { builder: "dockerfile", saved: { buildType: "dockerfile", dockerfile: "docker/Dockerfile" } }],
  ["a static site, once it's chosen", "static", { dockerfile: "FROM nginx:alpine\nEXPOSE 3000\n", builder: "static", env: providedPort(3000), previous: [done], saved: { buildType: "nixpacks" } }],
  ["a static site on its own port", undefined, { dockerfile: null, env: providedPort(3000), port: 80, previous: [done], saved: { buildType: "static" } }],
]) {
  test(`says when a URL's port may be wrong: ${label}`, async (t) => {
    const path = await fixture(t, dockerfile === null ? "index.html" : "Dockerfile");
    if (dockerfile !== null) await writeFile(join(path, "Dockerfile"), dockerfile);
    const current = { ...app, ...saved, env, domains: [{ ...domains[0], port }] };
    const client = {
      request: async (request) => request === "project.all" ? [project] : request === deployments ? previous : current,
      upload: async () => {},
    };
    const output = [];
    await deployDirectory(path, { service: "web", detach: true, builder }, client, { ...quiet, log: (line) => output.push(line) });
    assert.ok(output.includes("URL: https://web.203.0.113.10.traefik.me"));
    for (const [name, note] of Object.entries(notes(port))) {
      assert.equal(output.filter((line) => note.test(line)).length, name === expected ? 1 : 0, name);
    }
  });
}

const url = "URL: https://web.203.0.113.10.traefik.me";
const isPublic = /^This address is public: anyone who can reach your server can open it\./;

test("the run that gives a new app its URL says before the upload that it is public, and how to get none", async (t) => {
  const path = await fixture(t);
  const newApp = [
    { path: "project.all", value: [{ ...project, environments: [{ ...environment, applications: [] }] }] },
    { path: "application.create", method: "POST", value: app },
    ...startSteps().slice(2, -1),
    ...domainSteps(),
  ];
  const interrupted = [];
  const first = clientFor([...newApp, { path: "upload", error: new Error("Connection lost") }]);
  await assert.rejects(deployDirectory(path, { service: "web" }, first, { ...quiet, log: (line) => interrupted.push(line) }), /Connection lost/);
  first.done();
  assert.equal(interrupted.at(-2), url);
  assert.match(interrupted.at(-1), isPublic);
  assert.match(interrupted.at(-1), /--no-domain/);

  const output = [];
  const second = clientFor([...newApp, { path: "upload" }, { path: detail, value: { ...app, domains } }]);
  await deployDirectory(path, { service: "web", detach: true }, second, { ...quiet, log: (line) => output.push(line) });
  second.done();
  const uploaded = output.indexOf("Upload accepted; deployment queued.");
  assert.deepEqual(output.slice(0, uploaded), interrupted);
  assert.ok(output.includes(url, uploaded));
  assert.equal(output.filter((line) => isPublic.test(line)).length, 1);
});

test("the run that gives an existing private app its URL says that it is public", async (t) => {
  const path = await fixture(t);
  const client = clientFor([...startSteps([done]), { path: detail, value: app }, ...domainSteps()]);
  const output = [];
  await deployDirectory(path, { service: "web", domain: true, detach: true }, client, { ...quiet, log: (line) => output.push(line) });
  client.done();
  const note = output[output.indexOf(url) + 1];
  assert.match(note, isPublic);
  assert.doesNotMatch(note, /--no-domain/);
});

for (const [label, previous, flags] of [
  ["after a failed deployment", { ...done, status: "error" }, {}],
  ["after a failed deployment, with --no-domain", { ...done, status: "error" }, { domain: false }],
  ["after a successful deployment", done, {}],
]) {
  test(`a later run only prints the URL: ${label}`, async (t) => {
    const path = await fixture(t);
    const current = { ...app, domains };
    const client = clientFor([...startSteps([previous], "dockerfile", current), { path: detail, value: current }]);
    const output = [];
    await deployDirectory(path, { ...flags, service: "web", detach: true }, client, { ...quiet, log: (line) => output.push(line) });
    client.done();
    assert.ok(output.includes(url));
    assert.equal(output.some((line) => isPublic.test(line)), false);
  });
}

test("new applications respect --no-domain and local installations without managed Traefik", async (t) => {
  const path = await fixture(t);
  for (const [flags, options] of [[{ domain: false }, {}], [{}, { autoDomain: false }]]) {
    const client = clientFor([
      { path: "project.all", value: [{ ...project, environments: [{ ...environment, applications: [] }] }] },
      { path: "application.create", method: "POST", value: app },
      ...startSteps().slice(2), { path: detail, value: app },
    ]);
    await deployDirectory(path, { ...flags, service: "web", detach: true }, client, { ...quiet, ...options });
    client.done();
  }
});

test("URL output omits credentials, query strings, fragments and unsafe hostname characters", async (t) => {
  const path = await fixture(t);
  const domains = [
    { host: "user:url-secret@host.example.test", https: true },
    { host: "bad\u001bhost.example.test", https: true },
    { host: "web.example.test", path: "/expected?token=url-secret#hash", https: true },
  ];
  const client = clientFor([...startSteps(), { path: detail, value: { ...app, domains } }]);
  const output = [];
  await deployDirectory(path, { service: "web", detach: true }, client, { ...quiet, log: (line) => output.push(line) });
  client.done();
  assert.deepEqual(output.filter((line) => line.startsWith("URL: ")), ["URL: https://web.example.test/expected"]);
  assert.doesNotMatch(output.join("\n"), /url-secret|\u001b/);
});

test("failed explicit public deploy leaves the pre-existing service private", async (t) => {
  const path = await fixture(t);
  const steps = startSteps();
  steps.at(-1).error = new Error("Rejected upload");
  const client = clientFor(steps);
  await assert.rejects(deployDirectory(path, { service: "web", domain: true }, client, quiet), /Rejected upload/);
  client.done();
});

test("unavailable log or domain APIs do not mask a successful deployment", async (t) => {
  const path = await fixture(t);
  const unavailable = new DokployAuthError("Unavailable (HTTP 500)", "unreachable");
  const client = clientFor([...startSteps(),
    { path: deployments, value: [{ deploymentId: "new", status: "done" }] },
    { path: "deployment.readLogs?deploymentId=new&tail=10000", error: unavailable },
    { path: detail, value: app },
    { path: "domain.generateDomain", method: "POST", error: unavailable },
  ]);
  const output = [];
  await deployDirectory(path, { service: "web", domain: true }, client, { ...quiet, log: (line) => output.push(line) });
  client.done();
  assert.ok(output.some((line) => line.includes("temporarily unavailable")));
  assert.ok(output.some((line) => line.includes("No domain configured")));
});

test("streamed output and terminal errors mask application and build credentials", async (t) => {
  const path = await fixture(t);
  const current = { ...app, env: "SERVICE_TOKEN=env-sentinel\nLOG_LEVEL=debug\nDATABASE_URL=postgres://user:db%40sentinel@database/name", buildSecrets: 'MOUNT="build-sentinel"' };
  const steps = startSteps([], "dockerfile", current, `${current.env}\n${providedPort(3000)}`);
  const client = clientFor([...steps,
    { path: deployments, value: [{ deploymentId: "new", status: "error", errorMessage: "tool failed: build-sentinel" }] },
    { path: "deployment.readLogs?deploymentId=new&tail=10000", value: `curl https://user:url-sentinel@registry.test\nvalue env-sentinel / build-sentinel\npasswords db%40sentinel / db@sentinel\nlog level debug\nAuthorization: Bearer header-sentinel\n${"x".repeat(17000)}long-sentinel\n` },
  ]);
  const output = [];
  await assert.rejects(deployDirectory(path, { service: "web" }, client, { ...quiet, log: (line) => output.push(line) }), (error) => {
    assert.match(error.message, /tool failed/);
    assert.doesNotMatch(error.message, /sentinel/);
    return true;
  });
  client.done();
  assert.ok(output.includes("curl https://registry.test"));
  assert.ok(output.includes("log level debug"));
  assert.ok(output.includes("[Long build output line omitted]"));
  assert.doesNotMatch(output.join("\n"), /sentinel/);
});

test("explicit build secrets mask short, numeric and multiline values in output and errors", async (t) => {
  const path = await fixture(t);
  const current = {
    ...app, buildSecrets: 'MOUNT=xy\nCODE=${{project.PIN}}\nFILE="abc\\n7"\nMODE=node',
    environment: { project: { env: "PIN=01234567" } },
  };
  const client = clientFor([...startSteps([], "dockerfile", current, providedPort(3000)),
    { path: deployments, value: [{ deploymentId: "new", status: "error", errorMessage: "failed: xy 01234567" }] },
    { path: "deployment.readLogs?deploymentId=new&tail=10000", value: "values: x\u001b[32my 01234567 node\nabc\n7\n" },
  ]);
  const output = [];
  await assert.rejects(deployDirectory(path, { service: "web" }, client, { ...quiet, log: (line) => output.push(line) }), /failed: \*\*\* \*\*\*/);
  client.done();
  assert.ok(output.includes("values: *** *** ***"));
  assert.equal(output.filter((line) => line === "***").length, 2);
});

test("the build log is masked by the dashboard's rule", async (t) => {
  const path = await fixture(t);
  const secrets = {
    DB_PASS: "db-sentinel", GITHUB_PAT: "pat-sentinel", ENCRYPTION_KEY: "key-sentinel", PASSPHRASE: "long phrase-sentinel here",
    SMTP: "${{environment.MAIL_PASSWORD}}", STRIPE: "${{project.STRIPE_KEY}}",
  };
  const harmless = { PASSWORD_MIN_LENGTH: "8", TOKEN_LOGIN: "true", SECRET_STORE: "node" };
  const current = {
    ...app, env: Object.entries({ ...secrets, ...harmless }).map((pair) => pair.join("=")).join("\n"),
    environment: { env: "MAIL_PASSWORD=mail-sentinel", project: { env: "STRIPE_KEY=stripe-sentinel" } },
  };
  const line = "added 118 packages in 18s, node 22.1.0, strict: true";
  const client = clientFor([...startSteps([], "dockerfile", current, `${current.env}\n${providedPort(3000)}`),
    { path: deployments, value: [{ deploymentId: "new", status: "done" }] },
    { path: "deployment.readLogs?deploymentId=new&tail=10000", value: [
      ...Object.entries({ ...secrets, SMTP: "mail-sentinel", STRIPE: "stripe-sentinel" }).map((pair) => pair.join("=")), line, "",
    ].join("\n") },
    { path: detail, value: current },
  ]);
  const output = [];
  await deployDirectory(path, { service: "web" }, client, { ...quiet, log: (text) => output.push(text) });
  for (const key of Object.keys(secrets)) assert.ok(output.includes(`${key}=***`), key);
  assert.ok(output.includes(line));
  assert.doesNotMatch(output.join("\n"), /sentinel/);
});

test("a not-yet-created build log is retried and terminal log is printed before failure", async (t) => {
  const path = await fixture(t);
  const client = clientFor([
    ...startSteps(),
    { path: deployments, value: [{ deploymentId: "new/id", status: "running" }] },
    { path: "deployment.readLogs?deploymentId=new%2Fid&tail=10000", error: new Error("not found TOKEN=private") },
    { path: deployments, value: [{ deploymentId: "new/id", status: "error" }] },
    { path: "deployment.readLogs?deploymentId=new%2Fid&tail=10000", value: "Compiler failed without a trailing newline" },
  ]);
  const output = [];
  await assert.rejects(deployDirectory(path, { service: "web" }, client, { ...quiet, log: (line) => output.push(line) }), /Deployment new\/id failed/);
  client.done();
  assert.equal(output.at(-1), "Compiler failed without a trailing newline");
  assert.ok(output.every((line) => !line.includes("TOKEN=private")));
});

for (const [status, retryAfter, expected] of [
  [403, null, [0]],
  [405, null, [0]],
  [501, null, [0]],
  [404, null, [0, 2, 6, 8]],
  [429, "4", [0, 4, 5, 6, 7, 8]],
  [429, "30", [0]],
]) {
  test(`log HTTP ${status} (Retry-After ${retryAfter}) preserves status polling and schedules log retries`, async (t) => {
    const path = await fixture(t);
    const tries = [];
    let deploymentLists = 0;
    const start = Date.now();
    // The first list is the pre-upload snapshot. The remaining lists advance
    // the simulated status clock by one second per poll.
    const elapsedSeconds = () => Math.max(0, deploymentLists - 2);
    t.mock.method(Date, "now", () => start + elapsedSeconds() * 1000);
    t.mock.method(globalThis, "fetch", async (url) => {
      if (url.endsWith("/sign-in/email")) return new Response(null, { headers: { "set-cookie": "session=fixture" } });
      assert.match(url, /deployment\.readLogs\?/);
      tries.push(elapsedSeconds());
      if (tries.length > 1 && status === 429) return Response.json("Build resumed\n");
      return new Response(null, { status, headers: retryAfter ? { "retry-after": retryAfter } : {} });
    });
    const api = await connectDeployClient({ ...defaultConfig(), adminEmail: "test@example.invalid", adminPassword: "fixture" }, join(path, "cli.json"));
    const polls = Array.from({ length: 9 }, (_, index) => ({
      path: deployments, value: [{ deploymentId: "new", status: index === 8 ? "done" : "running" }],
    }));
    const client = clientFor([...startSteps(), ...polls, { path: detail, value: app }]);
    const request = client.request.bind(client);
    client.request = async (procedure, init) => {
      if (procedure.startsWith("deployment.readLogs?")) return api.request(procedure);
      if (procedure === deployments) deploymentLists++;
      return request(procedure, init);
    };
    const output = [];
    await deployDirectory(path, { service: "web" }, client, { ...quiet, timeoutMs: 15_000, log: (line) => output.push(line) });
    client.done();
    assert.deepEqual(tries, expected);
    assert.equal(output.includes("Build resumed"), retryAfter === "4");
  });
}

test("mock fetch: create generated URL with injected PORT, stream only new build, reuse domain and session", async (t) => {
  const source = await fixture(t, "package.json");
  const configFile = join(source, "config.json");
  const cfg = { ...defaultConfig(), adminEmail: "deploy@example.invalid", adminPassword: "fixture-only" };
  await writeFile(configFile, JSON.stringify(cfg), { mode: 0o600 });
  const current = { ...app, appName: "web-unique", env: "", domains: [] };
  let signins = 0;
  let uploads = 0;
  let domainCreates = 0;
  let generationCalls = 0;
  let polls = 0;
  const readIds = [];
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const pathname = new URL(url).pathname;
    const procedure = pathname.replace("/api/", "");
    calls.push(procedure);
    if (procedure === "auth/sign-in/email") {
      signins++;
      return new Response("{}", { headers: { "set-cookie": "session=fixture; Max-Age=3600; HttpOnly" } });
    }
    assert.equal(init.headers.Cookie, "session=fixture");
    assert.equal(init.headers.Origin, "http://localhost:3000");
    switch (procedure) {
      case "project.all": return Response.json([project]);
      case "application.one": return Response.json(current);
      case "deployment.all": {
        const old = { deploymentId: "old", status: "done" };
        if (!uploads) return Response.json([old]);
        polls++;
        return Response.json([{ deploymentId: "new/id", status: polls < 3 ? "running" : "done" }, old]);
      }
      case "application.update": {
        const body = JSON.parse(init.body);
        assert.equal(body.buildType, "nixpacks");
        if (body.env !== undefined) current.env = body.env;
        return Response.json({});
      }
      case "application.saveEnvironment": {
        const body = JSON.parse(init.body);
        current.env = body.env;
        return Response.json({});
      }
      case "domain.generateDomain":
        generationCalls++;
        assert.deepEqual(JSON.parse(init.body), { appName: "web-unique" });
        return Response.json("web.203.0.113.10.traefik.me");
      case "domain.create": {
        domainCreates++;
        const domain = JSON.parse(init.body);
        assert.equal(current.env, providedPort(3000));
        assert.deepEqual(domain, { applicationId: app.applicationId, host: "web.203.0.113.10.traefik.me", port: 3000, https: true, certificateType: "none" });
        current.domains.push(domain);
        return Response.json({});
      }
      case "application.dropDeployment": {
        uploads++;
        assert.equal(current.domains.length, uploads === 1 ? 0 : 1);
        assert.equal(init.body.get("applicationId"), app.applicationId);
        assert.equal(init.body.get("zip").type, "application/zip");
        const archive = Buffer.from(await init.body.get("zip").arrayBuffer());
        assert.equal(archive.includes(Buffer.from("config.json")), false, "config and session cache must never be uploaded");
        return Response.json({});
      }
      case "deployment.readLogs": {
        readIds.push(new URL(url).searchParams.get("deploymentId"));
        assert.equal(new URL(url).searchParams.get("tail"), "10000");
        return Response.json(polls < 3 ? "Build started\n" : "Build started\nBuild succeeded");
      }
      default: assert.fail(`Unexpected API procedure: ${procedure}`);
    }
  });
  const output = [];
  await deployDirectory(source, { service: "web", project: "demo", domain: true }, await connectDeployClient(cfg, configFile), { ...quiet, configFilePath: configFile, log: (line) => output.push(line) });
  assert.deepEqual(readIds, ["new/id", "new/id", "new/id"]);
  assert.equal(output.filter((line) => line === "Build started").length, 1);
  assert.equal(output.at(-3), "Build succeeded");
  assert.equal(output.at(-2), "URL: https://web.203.0.113.10.traefik.me");
  assert.match(output.at(-1), /^This address is public: /);
  assert.ok(calls.indexOf("domain.create") > calls.indexOf("application.dropDeployment"));
  const readsBeforeDetach = readIds.length;
  await deployDirectory(source, { service: "web", project: "demo", detach: true }, await connectDeployClient(cfg, configFile), { ...quiet, configFilePath: configFile });
  assert.equal(signins, 1);
  assert.equal(generationCalls, 1);
  assert.equal(domainCreates, 1);
  assert.equal(uploads, 2);
  assert.equal(readIds.length, readsBeforeDetach);
});
