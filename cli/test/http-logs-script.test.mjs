import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { renderHttpLogsRotation } from "../dist/lib.js";

const script = fileURLToPath(new URL("../../scripts/http-logs.sh", import.meta.url));
const dedicated = "/etc/dokploy/traefik/dynamic/switchyard-access/access.log";
const legacy = "/etc/dokploy/traefik/dynamic/access.log";

function run(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [script, ...args], { env });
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
if (args.includes('configure')) console.log(process.env.HTTP_TEST_RESULT);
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
    await fn(env, calls);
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
