import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFile, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { renderHttpLogsRotation } from "../dist/lib.js";

const scripts = fileURLToPath(new URL("../../scripts", import.meta.url));
const script = join(scripts, "http-logs.sh");
const dedicated = "/etc/dokploy/traefik/dynamic/switchyard-access/access.log";
const legacy = "/etc/dokploy/traefik/dynamic/access.log";

function run(args, env, file = script) {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [file, ...args], { env });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });
}

async function fixture(fn) {
  const dir = await mkdtemp(join(tmpdir(), "switchyard-http-shell-"));
  const record = join(dir, "calls.jsonl");
  try {
    await writeFile(join(dir, "docker"), `#!${process.execPath}
import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(process.env.HTTP_TEST_RECORD, JSON.stringify(args) + '\\n');
if (args.includes('-i')) readFileSync(0);
if (process.env.HTTP_TEST_FAILS && args.includes(process.env.HTTP_TEST_FAILS)) { console.error('docker: toomanyrequests'); process.exitCode = 125; }
else if (args.includes('configure') || args.includes('remove')) console.log(process.env.HTTP_TEST_RESULT);
else if (args.includes('acknowledge')) console.log('{}');
else if (args[0] === 'inspect' && args[1] === 'switchyard-http-logs') {
  if (process.env.HTTP_TEST_EXISTING) console.log(process.env.HTTP_TEST_EXISTING);
  else process.exitCode = 1;
} else if (args[0] === 'inspect') console.log('true');
`, { mode: 0o700 });
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, HTTP_TEST_RECORD: record, SWITCHYARD_HTTP_LOGS: "1" };
    const calls = async () => {
      try { return (await readFile(record, "utf8")).trim().split("\n").map(JSON.parse); }
      catch (error) { if (error.code === "ENOENT") return []; throw error; }
    };
    await fn(env, calls, dir);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test("standalone opt-out never invokes Docker", { skip: process.platform === "win32" }, async () => {
  await fixture(async (env, calls) => {
    assert.equal((await run(["--no-http-logs"], env)).code, 0);
    assert.deepEqual(await calls(), []);
  });
});

for (const sourcePath of [dedicated, legacy]) {
  test(`standalone Docker plan matches CLI for ${sourcePath}`, { skip: process.platform === "win32" }, async () => {
    await fixture(async (env, calls) => {
      const fileId = sourcePath === legacy ? "1:22" : "";
      env.HTTP_TEST_RESULT = JSON.stringify({ enabled: true, changed: true, sourcePath, fileId });
      const result = await run([], env);
      assert.equal(result.code, 0, result.output);
      const recorded = await calls();
      const launch = recorded.find((args) => args.includes("--name"));
      assert.deepEqual(launch, renderHttpLogsRotation(sourcePath, fileId).runArgs);
      assert.deepEqual(recorded.filter((args) => args[0] === "restart").map((args) => args.at(-1)), ["dokploy-traefik", "switchyard-traefik"]);
      assert.ok(recorded.at(-1).includes("acknowledge"));
    });
  });
}

test("standalone unchanged config keeps existing proxies and retention running", { skip: process.platform === "win32" }, async () => {
  await fixture(async (env, calls) => {
    env.HTTP_TEST_RESULT = JSON.stringify({ enabled: true, changed: false, sourcePath: dedicated });
    env.HTTP_TEST_EXISTING = `${renderHttpLogsRotation(dedicated).hash}|true`;
    const result = await run([], env);
    assert.equal(result.code, 0, result.output);
    assert.equal((await calls()).length, 2);
  });
});

test("without the container that limits the log, Traefik doesn't record", { skip: process.platform === "win32" }, async () => {
  await fixture(async (env, calls) => {
    Object.assign(env, { HTTP_TEST_RESULT: JSON.stringify({ enabled: true, changed: true, sourcePath: dedicated }), HTTP_TEST_FAILS: "--name" });
    const result = await run([], env);
    assert.equal(result.code, 1);
    assert.match(result.output, /The container that limits the size of the HTTP logs didn't start, so Traefik doesn't record them\./);
    const after = (await calls()).slice(3);
    assert.ok(after[0].includes("remove"), after[0].join(" "));
    assert.deepEqual(after.filter((args) => args[0] === "restart").map((args) => args.at(-1)), ["dokploy-traefik", "switchyard-traefik"]);
    assert.deepEqual(after.at(-1), ["rm", "-f", "switchyard-http-logs"]);
  });
});

for (const [name, args, last] of [["dokploy-up.sh", [], "ps"], ["local-ingress.sh", ["up"], "switchyard-traefik"]]) {
  test(`${name} goes on when the helper for HTTP logs can't be downloaded`, { skip: process.platform !== "linux" }, async () => {
    await fixture(async (env, calls, dir) => {
      const copy = join(dir, "scripts");
      await cp(scripts, copy, { recursive: true });
      await appendFile(join(copy, "lib.sh"), "\nrequire_root() { :; }\nensure_docker() { :; }\ndockerd_running() { :; }\nconverge_traefik_metrics() { :; }\n");
      const result = await run(args, { ...env, HTTP_TEST_FAILS: "configure" }, join(copy, name));
      assert.equal(result.code, 0, result.output);
      assert.match(result.output, /toomanyrequests/);
      assert.match(result.output, /HTTP logs are off for now \(see above\)\. Everything else goes on\./);
      const recorded = await calls();
      const failed = recorded.findIndex((call) => call.includes("configure"));
      assert.ok(recorded.findIndex((call) => call.includes(last)) > failed, JSON.stringify(recorded.slice(failed + 1)));
    });
  });
}
