import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFile, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { defaultConfig, ensureHttpLogs, renderHttpLogsRotation, saveConfig } from "../dist/lib.js";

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
} else if (process.env.HTTP_TEST_HEALTHY && args.includes('name=dokploy.1.')) console.log('dokploy-container');
else if (args[0] === 'inspect') console.log(args.at(-1) === 'dokploy-container' ? 'healthy' : process.env.HTTP_TEST_TRAEFIK ?? 'true');
else if (args[0] === 'service' && args[1] === 'ps') console.log(process.env.HTTP_TEST_SERVICE ?? '');
else if (args[0] === 'network') console.log(process.env.HTTP_TEST_NETWORK ?? '');
else if (args[2] === 'dokploy-traefik' && process.env.HTTP_TEST_STOPPED) { // The container is there, and no service.
  if (args[0] === 'service') process.exitCode = 1;
  else console.log(!process.env.HTTP_TEST_FAILS && readFileSync(process.env.HTTP_TEST_RECORD, 'utf8').includes('["start"') ? 'running' : process.env.HTTP_TEST_STOPPED);
} else if (args[2] === 'dokploy-traefik' && process.env.HTTP_TEST_MISSING && (process.env.HTTP_TEST_FAILS === '-d' || !readFileSync(process.env.HTTP_TEST_RECORD, 'utf8').includes('"run","-d"'))) {
  console.log(''); // As Docker does.
  if (args[0] !== process.env.HTTP_TEST_MISSING) process.exitCode = 1;
} else if (args[0] === 'service' && args[1] === 'inspect') console.log(process.env.HTTP_TEST_PORTS ?? '');
else if (args[0] === 'container') {
  const calls = readFileSync(process.env.HTTP_TEST_RECORD, 'utf8'); // This one is in it already.
  const recording = calls.lastIndexOf('"configure"') > calls.lastIndexOf('"remove"');
  console.log(process.env.HTTP_TEST_CRASHES === 'always' || (process.env.HTTP_TEST_CRASHES && recording) ? 'restarting start' : 'running start');
}
`, { mode: 0o700 });
    await writeFile(join(dir, "sleep"), "#!/bin/sh\n", { mode: 0o700 });
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, HTTP_TEST_RECORD: record, SWITCHYARD_HTTP_LOGS: "1", SWITCHYARD_CONFIG: join(dir, "config.json") };
    const calls = async () => {
      try { return (await readFile(record, "utf8")).trim().split("\n").map(JSON.parse); }
      catch (error) { if (error.code === "ENOENT") return []; throw error; }
    };
    await fn(env, calls, dir);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test("standalone opt-out never invokes Docker", { skip: process.platform === "win32" }, async () => {
  for (const [args, value, output] of [
    [["--no-http-logs"], "1", "HTTP logs stay as they are. To stop a recording: `switchyard up --no-http-logs`.\n"],
    [[], "0", ""], // `switchyard up` sets this. It takes care of the logs itself, later, and says so.
  ]) {
    await fixture(async (env, calls) => {
      assert.deepEqual(await run(args, { ...env, SWITCHYARD_HTTP_LOGS: value }), { code: 0, output });
      assert.deepEqual(await calls(), []);
    });
  }
});

test("dokploy-up.sh --no-http-logs leaves HTTP logs as they are, and says so", { skip: process.platform !== "linux" }, async () => {
  await fixture(async (env, calls, dir) => {
    const result = await runCopy("dokploy-up.sh", ["--no-http-logs"], env, dir);
    assert.equal(result.code, 0, result.output);
    assert.ok(!(await calls()).some((args) => args.includes("configure")));
    assert.match(result.output, /^HTTP logs stay as they are\. /m);
  });
});

test("standalone Docker plan matches CLI", { skip: process.platform === "win32" }, async () => {
  await fixture(async (env, calls) => {
    env.HTTP_TEST_RESULT = JSON.stringify({ enabled: true, changed: true, sourcePath: dedicated });
    const result = await run([], env);
    assert.equal(result.code, 0, result.output);
    const recorded = await calls();
    const launch = recorded.find((args) => args.includes("--name"));
    assert.deepEqual(launch, renderHttpLogsRotation().runArgs);
    assert.deepEqual(recorded.filter((args) => args[0] === "restart").map((args) => args.at(-1)), ["dokploy-traefik", "switchyard-traefik"]);
    assert.ok(recorded.at(-1).includes("acknowledge"));
  });
});

test("the script never cuts Dokploy's own request log", { skip: process.platform === "win32" }, async () => {
  for (const existing of ["", "another|true"]) {
    await fixture(async (env, calls) => {
      Object.assign(env, { HTTP_TEST_RESULT: JSON.stringify({ enabled: true, changed: false, sourcePath: legacy, fileId: "1:22" }), HTTP_TEST_EXISTING: existing });
      const result = await run([], env);
      assert.equal(result.code, 0, result.output);
      assert.deepEqual((await calls()).slice(1).map((args) => args.slice(0, 3).join(" ")), ["inspect switchyard-http-logs --format", ...(existing ? ["rm -f switchyard-http-logs"] : [])]);
    });
  }
});

test("standalone unchanged config keeps existing proxies and retention running", { skip: process.platform === "win32" }, async () => {
  await fixture(async (env, calls) => {
    env.HTTP_TEST_RESULT = JSON.stringify({ enabled: true, changed: false, sourcePath: dedicated });
    env.HTTP_TEST_EXISTING = `${renderHttpLogsRotation().hash}|true`;
    const result = await run([], env);
    assert.equal(result.code, 0, result.output);
    assert.equal((await calls()).length, 2);
  });
});

test("without the container that limits the log, Traefik doesn't record", { skip: process.platform === "win32" }, async () => {
  for (const [what, changed, restarted] of [
    ["Traefik hasn't read the new settings yet, so the sites stay up", true, []],
    ["Traefik records already", false, ["dokploy-traefik", "switchyard-traefik"]],
  ]) {
    await fixture(async (env, calls) => {
      Object.assign(env, { HTTP_TEST_RESULT: JSON.stringify({ enabled: true, changed, sourcePath: dedicated }), HTTP_TEST_FAILS: "--name" });
      const result = await run([], env);
      assert.equal(result.code, 1);
      assert.match(result.output, /The container that limits the size of the HTTP logs didn't start, so Traefik doesn't record them\./);
      const after = (await calls()).slice(3);
      assert.ok(after[0].includes("remove"), after[0].join(" "));
      assert.deepEqual(after.filter((args) => args[0] === "restart").map((args) => args.at(-1)), restarted, what);
      assert.deepEqual(after.at(-1), ["rm", "-f", "switchyard-http-logs"]);
    });
  }
});

for (const [name, crashes, message, steps] of [
  ["when Traefik doesn't stay up with HTTP logs, it gets its old settings back", "recording",
    /HTTP logs are off, because Traefik didn't keep running with them\. Its old settings are back, and it runs again\./,
    ["configure", "restart", "restart", "remove", "restart", "restart", "acknowledge", "rm"]],
  ["when Traefik doesn't restart properly without HTTP logs either, the script says so", "always",
    /Traefik, which serves your sites, didn't restart properly\. 'docker logs dokploy-traefik' says why\./,
    ["configure", "restart", "restart", "remove", "restart", "restart"]],
]) {
  test(name, { skip: process.platform === "win32" }, async () => {
    await fixture(async (env, calls) => {
      Object.assign(env, { HTTP_TEST_RESULT: JSON.stringify({ enabled: true, changed: true, sourcePath: dedicated }), HTTP_TEST_CRASHES: crashes });
      const result = await run([], env);
      assert.equal(result.code, 1);
      assert.match(result.output, message);
      const step = (args) => ["configure", "remove", "acknowledge"].find((action) => args.includes(action)) ?? args[0];
      assert.deepEqual((await calls()).map(step).filter((name) => ["configure", "remove", "acknowledge", "restart", "rm"].includes(name)), steps);
    });
  });
}

/** Runs a script that would otherwise change this machine's Docker. */
async function runCopy(name, args, env, dir) {
  const copy = join(dir, "scripts");
  await cp(scripts, copy, { recursive: true });
  await appendFile(join(copy, "lib.sh"), "\nrequire_root() { :; }\nensure_docker() { :; }\ndockerd_running() { :; }\nconverge_traefik_metrics() { :; }\n");
  const file = join(copy, name);
  await writeFile(file, (await readFile(file, "utf8")).replaceAll("/etc/switchyard", dir).replaceAll("/etc/dokploy", join(dir, "dokploy")));
  return run(args, env, file);
}

test("dokploy-status.sh says when Traefik is down, because no site can be reached then", { skip: process.platform !== "linux" }, async () => {
  await fixture(async (env, calls, dir) => {
    const { output } = await runCopy("dokploy-status.sh", [], { ...env, HTTP_TEST_STOPPED: "exited" }, dir);
    assert.ok(output.includes("Traefik is stopped, so your sites can't be reached. 'switchyard up' or 'make up' starts it."), output);
    for (const crashes of ["", "always"]) {
      const result = await runCopy("dokploy-status.sh", [], { ...env, HTTP_TEST_CRASHES: crashes }, dir);
      assert.equal(result.code, 0, result.output);
      assert.equal(/Traefik isn't running, so your sites can't be reached\./.test(result.output), Boolean(crashes), result.output);
    }
  });
});

// Only Dokploy's installer starts Traefik, near its end.
test("dokploy-up.sh starts Traefik after an install that was cut off", { skip: process.platform !== "linux" }, async (t) => {
  const missing = "There's no Traefik, so your sites can't be reached, unless another program serves them. 'switchyard up' or 'make up' starts it.";
  for (const [what, { env: extra = {}, skipTraefik = false, settings = "before" }, said, starts, looks] of [
    ["it's missing", {}, "Starting Traefik, which serves your sites...", 1],
    ["Dokploy is still starting", { settings: "later" }, "Starting Traefik, which serves your sites...", 1],
    ["Dokploy doesn't start", { settings: "never" }, "It has no settings yet. Dokploy writes them when it starts:", 0, 80],
    ["Dokploy runs, but hasn't written its settings", { settings: "never", env: { HTTP_TEST_HEALTHY: "1" } }, "It has no settings yet. Dokploy writes them when it starts:", 0, 1],
    ["the image can't be downloaded", { env: { HTTP_TEST_FAILS: "-d" } }, "It didn't start (see above).", 1],
    ["it runs", { env: { HTTP_TEST_MISSING: "" } }, "", 0],
    ["it's a service, as on older installs", { env: { HTTP_TEST_MISSING: "service" } }, "", 0],
    ["`up --skip-traefik` runs", { env: { SWITCHYARD_SKIP_TRAEFIK: "1" } }, "", 0],
    ["`up --skip-traefik` ran before", { skipTraefik: true }, "", 0],
  ]) {
    await t.test(what, async () => {
      await fixture(async (env, calls, dir) => {
        saveConfig({ ...defaultConfig("linux"), skipTraefik }, env.SWITCHYARD_CONFIG);
        const traefik = join(dir, "dokploy", "traefik");
        const write = `mkdir -p '${traefik}' && touch '${traefik}/traefik.yml'`;
        if (settings === "before") spawnSync("sh", ["-c", write]);
        if (settings === "later") await writeFile(join(dir, "sleep"), `#!/bin/sh\n${write}\n`);
        const { code, output } = await runCopy("dokploy-up.sh", [], { ...env, SWITCHYARD_HTTP_LOGS: "0", HTTP_TEST_MISSING: "container-is-missing", ...extra }, dir);
        assert.equal(code, 0, output);
        assert.ok(output.includes(said), output);
        assert.equal(/Starting Traefik/.test(output), said !== "", output);
        const made = (await calls()).filter((args) => args[0] === "run");
        assert.equal(made.length, starts, output);
        // The status at the end looks once more.
        if (looks) assert.equal((await calls()).filter((args) => args.includes("name=dokploy.1.")).length, looks + 1);
        assert.equal(output.includes(missing), said !== "" && !said.startsWith("Starting"), output);
        // As in Dokploy's installer.
        if (starts) assert.equal(made[0].join(" "), `run -d --name dokploy-traefik --restart always --network dokploy-network -v ${traefik}/traefik.yml:/etc/traefik/traefik.yml -v ${traefik}/dynamic:${traefik}/dynamic -v /var/run/docker.sock:/var/run/docker.sock:ro -p 80:80/tcp -p 443:443/tcp -p 443:443/udp traefik:v3.8.0`);
      });
    });
  }
});

test("dokploy-up.sh starts a Traefik that was stopped, or cut off while it started", { skip: process.platform !== "linux" }, async () => {
  for (const [state, extra, starts, failed] of [
    ["exited", {}, 1, false],
    ["created", {}, 1, false],
    ["exited", { HTTP_TEST_FAILS: "start" }, 1, true],
    ["exited", { SWITCHYARD_SKIP_TRAEFIK: "1" }, 0, false],
    ["restarting", {}, 0, false], // Docker does it already.
  ]) {
    await fixture(async (env, calls, dir) => {
      const { code, output } = await runCopy("dokploy-up.sh", [], { ...env, SWITCHYARD_HTTP_LOGS: "0", HTTP_TEST_STOPPED: state, ...extra }, dir);
      assert.equal(code, 0, output);
      const recorded = await calls();
      assert.deepEqual(recorded.filter((args) => args[0] === "start"), Array(starts).fill(["start", "dokploy-traefik"]), output);
      assert.equal(recorded.some((args) => args[0] === "run"), false, output);
      assert.equal(output.includes("It didn't start (see above)."), failed, output);
    });
  }
});

test("dokploy-status.sh names the port that Dokploy really has", { skip: process.platform !== "linux" }, async () => {
  await fixture(async (env, calls, dir) => {
    for (const [ports, set, expected] of [["3300", "", 3300], ["3000\n3300", "", 3300], ["", "", 3000], ["3300", "4000", 4000]]) {
      const result = await runCopy("dokploy-status.sh", [], { ...env, HTTP_TEST_PORTS: ports, DOKPLOY_PORT: set }, dir);
      assert.equal(result.code, 0, result.output);
      assert.ok(result.output.includes(`(also http://localhost:${expected} on this host)`), result.output);
    }
  });
});

test("local-ingress.sh starts its Traefik again when the network was deleted, because nobody reaches it any more", { skip: process.platform !== "linux" }, async () => {
  await fixture(async (env, calls, dir) => {
    const up = async (existing, network) => {
      const before = (await calls()).length;
      const result = await runCopy("local-ingress.sh", ["up"], { ...env, SWITCHYARD_HTTP_LOGS: "0", HTTP_TEST_TRAEFIK: existing, HTTP_TEST_NETWORK: network }, dir);
      assert.equal(result.code, 0, result.output);
      return (await calls()).slice(before).find((args) => args.includes("--name"));
    };
    const hash = (await up("", "first")).find((arg) => arg.startsWith("switchyard.config-hash=")).split("=")[1];
    assert.equal(await up(`${hash}|true|first`, "first"), undefined);
    assert.ok(await up(`${hash}|true|first`, "second"));
    assert.ok(await up(`${hash}|true|`, "second"));
  });
});

for (const [name, args, last] of [["dokploy-up.sh", [], "ps"], ["local-ingress.sh", ["up"], "switchyard-traefik"]]) {
  test(`${name} goes on when the helper for HTTP logs can't be downloaded`, { skip: process.platform !== "linux" }, async () => {
    await fixture(async (env, calls, dir) => {
      const result = await runCopy(name, args, { ...env, HTTP_TEST_FAILS: "configure" }, dir);
      assert.equal(result.code, 0, result.output);
      assert.match(result.output, /toomanyrequests/);
      assert.match(result.output, /HTTP logs are off for now \(see above\)\. Everything else goes on\./);
      const recorded = await calls();
      const failed = recorded.findIndex((call) => call.includes("configure"));
      assert.ok(recorded.findIndex((call) => call.includes(last)) > failed, JSON.stringify(recorded.slice(failed + 1)));
    });
  });
}

test("`make up` leaves HTTP logs off after `switchyard up --no-http-logs`", { skip: process.platform !== "linux" }, async () => {
  for (const httpLogs of [false, true]) {
    await fixture(async (env, calls, dir) => {
      saveConfig({ ...defaultConfig("linux"), httpLogs }, env.SWITCHYARD_CONFIG);
      const result = await runCopy("dokploy-up.sh", [], { ...env, HTTP_TEST_RESULT: JSON.stringify({ enabled: true, changed: true, sourcePath: dedicated }) }, dir);
      assert.equal(result.code, 0, result.output);
      assert.equal((await calls()).some((args) => args.includes("configure") || args[0] === "restart"), httpLogs, result.output);
      assert.equal(result.output.includes("HTTP logs are off in Switchyard's settings, so nothing was changed. To switch them on: `switchyard up --http-logs`."), !httpLogs, result.output);
    });
  }
});

test("the script says the same as `switchyard up` when it switches HTTP logs on", { skip: process.platform === "win32" }, async () => {
  for (const [running, expected, service = ""] of [["false", /^HTTP logs are on: from now on/, "task-id"], ["true", /each visit to your sites, .* the visitor's IP address\..*To stop it: `npx switchyard-cli@latest up --no-http-logs`/], ["false", /Nothing is recorded yet/]]) {
    await fixture(async (env) => {
      Object.assign(env, { HTTP_TEST_RESULT: JSON.stringify({ enabled: true, changed: true, sourcePath: dedicated }), HTTP_TEST_TRAEFIK: running, HTTP_TEST_SERVICE: service });
      const said = [];
      await ensureHttpLogs(defaultConfig("linux"), (message) => said.push(message), async (args) => {
        const stdout = args.includes("configure") ? env.HTTP_TEST_RESULT : args[0] === "container" ? "running start" : args[0] === "service" ? service : running;
        return { code: 0, stdout, stderr: "" };
      }, 0);
      assert.match(said.at(-1), expected);
      const { output } = await run([], env);
      assert.equal(output, `${said.at(-1)}\n`);
    });
  }
});
