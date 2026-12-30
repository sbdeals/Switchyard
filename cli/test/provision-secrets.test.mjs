import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";

import { defaultConfig, dockerDesktopPlatform, ensureSwitchyard, metricsStoreUrl, renderContainer } from "../dist/lib.js";

const secrets = {
  adminPassword: "SYNTH-admin-pw-123 ' \" $(`literal`)\nend",
  sessionSecret: "SYNTH-session-secret-456",
  storePassword: "SYNTH-store-pw-789 ' \" $(`literal`)\r\nend\n",
};

function assertNoSecrets(args) {
  for (const value of [...Object.values(secrets), encodeURIComponent(secrets.storePassword)]) {
    assert.ok(args.every((arg) => !arg.includes(value)), "argv contains a secret");
  }
}

// Keep the developer's selected engine out of the fake Desktop installs.
test.beforeEach((t) => {
  const { DOCKER_HOST, DOCKER_CONTEXT } = process.env;
  delete process.env.DOCKER_HOST;
  delete process.env.DOCKER_CONTEXT;
  t.after(() => {
    if (DOCKER_HOST !== undefined) process.env.DOCKER_HOST = DOCKER_HOST;
    if (DOCKER_CONTEXT !== undefined) process.env.DOCKER_CONTEXT = DOCKER_CONTEXT;
  });
});

function fakeDocker(t, failCreate = false) {
  const dir = mkdtempSync(join(tmpdir(), "switchyard-argv-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const capture = join(dir, "calls.jsonl");
  writeFileSync(join(dir, "docker"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const env = Object.fromEntries(["DOKPLOY_PASSWORD", "SWITCHYARD_SESSION_SECRET", "SWITCHYARD_STORE_URL", "POSTGRES_PASSWORD"].map(k => [k, process.env[k]]));
const fileIndex = args.indexOf("--env-file");
const envFile = fileIndex < 0 ? undefined : args[fileIndex + 1];
fs.appendFileSync(${JSON.stringify(capture)}, JSON.stringify({ args, env, envFile,
  contents: envFile && fs.readFileSync(envFile, "utf8"),
  mode: envFile && (fs.statSync(envFile).mode & 0o777) }) + "\\n", { mode: 0o600 });
if (args[0] === "inspect") process.exit(1);
if (args[0] === "info") fs.writeSync(1, '["desktop","active",true,""]');
if (args[0] === "node" && args[1] === "ls") fs.writeSync(1, "node1");
if (args[0] === "network" && args[1] === "inspect") fs.writeSync(1, "overlay swarm true");
if (args[0] === "service" && args[1] === "inspect" && args[2] === "switchyard-metrics") process.exit(1);
if (args[0] === "service" && args[1] === "create") process.exit(${failCreate ? 1 : 0});
if (args[0] === "service" && args[1] === "ls") {
  if (args.at(-1) === "json") {
    for (const Name of ["dokploy", "dokploy-postgres", "dokploy-redis", "switchyard-metrics"]) fs.writeSync(1, JSON.stringify({ Name, Replicas: "1/1" }) + "\\n");
  } else fs.writeSync(1, "1/1\\n");
}
`, { mode: 0o700 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${oldPath}`;
  t.after(() => { process.env.PATH = oldPath; });
  return { dir, calls: () => readFileSync(capture, "utf8").trim().split("\n").map(JSON.parse) };
}

test("dashboard argv excludes secrets and secret changes still change its fingerprint", () => {
  const cfg = { ...defaultConfig("linux"), ...secrets };
  const plan = renderContainer(cfg, "1.0.0");
  assertNoSecrets(plan.runArgs);
  assert.deepEqual(plan.runEnv, {
    DOKPLOY_PASSWORD: secrets.adminPassword,
    SWITCHYARD_SESSION_SECRET: secrets.sessionSecret,
    SWITCHYARD_STORE_URL: metricsStoreUrl(cfg),
  });
  for (const key of Object.keys(secrets)) {
    assert.notEqual(plan.hash, renderContainer({ ...cfg, [key]: `${cfg[key]}-rotated` }, "1.0.0").hash);
  }
});

test("ensureSwitchyard supplies byte-identical secrets to the Docker child environment", { skip: process.platform === "win32" }, async (t) => {
  const fake = fakeDocker(t);
  const cfg = { ...defaultConfig("linux"), ...secrets };
  assert.equal(await ensureSwitchyard(cfg, "1.0.0", () => {}), "created");
  const calls = fake.calls();
  calls.forEach(({ args }) => assertNoSecrets(args));
  const child = calls.find(({ args }) => args[0] === "run");
  for (const [key, value] of Object.entries(renderContainer(cfg, "1.0.0").runEnv)) {
    assert.equal(child.env[key], value);
    assert.ok(child.args.includes(key));
  }
});

for (const failCreate of [false, true]) {
  test(`Docker Desktop metrics env file preserves the password and is removed after ${failCreate ? "failure" : "success"}`, { skip: process.platform === "win32" }, async (t) => {
    const fake = fakeDocker(t, failCreate);
    const cfg = { ...defaultConfig("docker-desktop"), ...secrets };
    const provision = dockerDesktopPlatform.ensureDokploy(cfg, { force: false }, () => {});
    if (failCreate) await assert.rejects(provision, /Creating switchyard-metrics failed/);
    else await provision;
    const calls = fake.calls();
    calls.forEach(({ args }) => assertNoSecrets(args));
    const child = calls.find(({ args }) => args[0] === "service" && args[1] === "create");
    assert.equal(child.contents, "POSTGRES_PASSWORD\n");
    assert.equal(child.mode, 0o600);
    assert.equal(child.env.POSTGRES_PASSWORD, secrets.storePassword);
    assert.ok(child.args.includes("type=volume,source=switchyard-metrics,target=/var/lib/postgresql/data"));
    assert.equal(existsSync(dirname(child.envFile)), false);
  });

  test(`store shell script accepts exported secrets and removes its env file after ${failCreate ? "failure" : "success"}`, { skip: process.platform === "win32" }, (t) => {
    const fake = fakeDocker(t, failCreate);
    // Only the store launcher is under test; stub host setup so no daemon or
    // root-owned configuration can be touched even when tests run as root.
    copyFileSync(new URL("../../scripts/switchyard-store-up.sh", import.meta.url), join(fake.dir, "switchyard-store-up.sh"));
    writeFileSync(join(fake.dir, "lib.sh"), [
      "require_root() { :; }", "ensure_docker() { :; }", "service_exists() { return 1; }",
      "wait_service_converged() { return 0; }", "log() { :; }", "ok() { :; }",
      "warn() { :; }", "die() { exit 1; }", "",
    ].join("\n"));
    const result = spawnSync("bash", [join(fake.dir, "switchyard-store-up.sh")], {
      env: { ...process.env, SWITCHYARD_METRICS_PASSWORD: secrets.storePassword }, encoding: "utf8",
    });
    assert.equal(result.status, failCreate ? 1 : 0, result.stderr);
    const calls = fake.calls();
    calls.forEach(({ args }) => assertNoSecrets(args));
    const child = calls.find(({ args }) => args[0] === "service" && args[1] === "create");
    assert.equal(child.contents, "POSTGRES_PASSWORD\n");
    assert.equal(child.mode, 0o600);
    assert.equal(child.env.POSTGRES_PASSWORD, secrets.storePassword);
    assert.ok(child.args.includes("type=volume,source=switchyard-metrics,target=/var/lib/postgresql/data"));
    assert.equal(existsSync(child.envFile), false);
  });
}

/**
 * An install on Windows and macOS. `have` is what Docker has already, `inContainer` what the
 * database's container sees as the password, and `starting` how often the database isn't ready yet.
 */
function oldInstall(t, { have, inContainer, starting = 0 }) {
  const dir = mkdtempSync(join(tmpdir(), "switchyard-old-data-"));
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; rmSync(dir, { recursive: true, force: true }); });
  for (const [name, content = ""] of have) writeFileSync(join(dir, name), content);
  writeFileSync(join(dir, "docker"), `#!/bin/bash
cd "${dir}"
case "$1 $2" in
  "info "*) echo '["desktop","active",true,""]' ;;
  "node ls") echo node1 ;;
  "network inspect") echo "overlay swarm true" ;;
  "volume inspect" | "secret inspect" | "service inspect") [ -e "$1-$3" ] ;;
  "secret create") cat > "secret-$3"; echo "secret $3" >> calls ;;
  "service create")
    while [ "$1" != --name ]; do shift; done
    echo "service $2" >> calls
    echo "\${!#}" > "$2.image" ;;
  "service ls") for name in dokploy dokploy-postgres; do echo "{\\"Name\\":\\"$name\\",\\"Replicas\\":\\"1/1\\"}"; done ;;
  "ps -q") [ "$4" != label=com.docker.swarm.service.name=dokploy-postgres ] || printf 'database\\r\\n' ;;
  "exec "*)
    [ "$3" = database ] || exit 1 # docker exec -i must receive the ID without the Windows CR.
    # Like WSL's localhost: when the input ends, the connection is over and the answer is lost.
    "${process.execPath}" -e 'process.stdin.resume().on("end", () => process.exit(1)); setTimeout(process.exit, 300, 0)' || exit 0
    [ "$2" != -i ] || shift
    shift 2; "\${@//\\/run\\/secrets\\/dokploy_postgres_password/${inContainer ?? "secret-dokploy_postgres_password"}}" ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(dir, "psql"), `#!/bin/bash
echo >> tries; [ $(wc -l < tries) -gt ${starting} ] || { echo "the database system is starting up" >&2; exit 2; }
echo "$* < $(cat)" >> calls
`, { mode: 0o755 });
  writeFileSync(join(dir, "sleep"), "#!/bin/sh\n", { mode: 0o755 });
  process.env.PATH = `${dir}${delimiter}${path}`;
  const read = (name) => existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "";
  const log = [];
  t.mock.method(globalThis, "setTimeout", () => assert.fail("Dokploy and Postgres are already running"));
  return {
    up: (force = false) => dockerDesktopPlatform.ensureDokploy({ ...defaultConfig("docker-desktop"), store: false }, { force }, (line) => log.push(line)),
    image: () => read("dokploy.image").trim(),
    calls: () => read("calls").split("\n").filter(Boolean), password: () => read("secret-dokploy_postgres_password"), log,
  };
}
const setPassword = (password) => `-q -v ON_ERROR_STOP=1 -v pw=${password} -U dokploy -d dokploy < ALTER USER dokploy WITH PASSWORD :'pw'`;

test("--force strips CRLF from the container ID and resets the old database password before Dokploy starts", { skip: process.platform === "win32" }, async (t) => {
  const { up, calls, password } = oldInstall(t, { have: [["volume-dokploy-postgres"]], starting: 3 });
  await assert.rejects(up(), (error) => {
    assert.match(error.message, /^Found Dokploy's data from an earlier install \(the dokploy-postgres volume\), but the database's password is gone\./);
    // The way that keeps the data comes first.
    assert.ok(error.message.indexOf("`switchyard up --force`") < error.message.indexOf("--purge"), error.message);
    return true;
  });
  assert.deepEqual(calls(), []);

  await up(true);
  assert.match(password(), /^[0-9a-f]{48}$/);
  assert.deepEqual(calls(), ["secret dokploy_postgres_password", "secret dokploy_auth_secret",
    "service dokploy-postgres", setPassword(password()), "service dokploy-redis", "service dokploy"]);
});

test("on Windows and macOS, `up` after `down` leaves the database's password as it is", { skip: process.platform === "win32" }, async (t) => {
  const { up, calls } = oldInstall(t, { have: [["volume-dokploy-postgres"], ["secret-dokploy_postgres_password", "made-in-PowerShell\r\n"], ["secret-dokploy_auth_secret"]] });
  await up();
  assert.deepEqual(calls(), ["service dokploy-postgres", setPassword("made-in-PowerShell"), "service dokploy-redis", "service dokploy"]);
});

test("on Windows and macOS, a password that can't be read isn't set, and the install goes on", { skip: process.platform === "win32" }, async (t) => {
  for (const inContainer of ["missing", "volume-dokploy-postgres"]) {
    const { up, calls, log } = oldInstall(t, { have: [["volume-dokploy-postgres"], ["secret-dokploy_postgres_password", "x"], ["secret-dokploy_auth_secret"]], inContainer });
    await up();
    assert.deepEqual(calls(), ["service dokploy-postgres", "service dokploy-redis", "service dokploy"]);
    assert.ok(log.some((line) => line.startsWith("Couldn't set it")), log.join("\n"));
  }
});

for (const version of [undefined, "v0.30.10"]) {
  test(`Docker Desktop installs ${version ?? "the default Dokploy"} without resetting the password or waiting for missing Redis`, { skip: process.platform === "win32" }, async (t) => {
    const previous = process.env.DOKPLOY_VERSION;
    t.after(() => {
      if (previous === undefined) delete process.env.DOKPLOY_VERSION;
      else process.env.DOKPLOY_VERSION = previous;
    });
    if (version === undefined) delete process.env.DOKPLOY_VERSION;
    else process.env.DOKPLOY_VERSION = version;
    const { up, calls, image } = oldInstall(t, { have: [] });
    await up();
    assert.equal(image(), `dokploy/dokploy:${version ?? "v0.32.0"}`);
    assert.deepEqual(calls(), ["secret dokploy_postgres_password", "secret dokploy_auth_secret", "service dokploy-postgres", "service dokploy-redis", "service dokploy"]);
  });
}
