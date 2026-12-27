import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { defaultConfig, ensureHttpLogs, renderHttpLogsRotation, run, UserError } from "../dist/lib.js";

const DEDICATED = "/etc/dokploy/traefik/dynamic/switchyard-access/access.log";
const LEGACY = "/etc/dokploy/traefik/dynamic/access.log";
const success = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const failure = { code: 1, stdout: "", stderr: "private-operator-secret" };
// The last one stands for the settings of this machine's own Traefik.
const ensure = (cfg, fake, settings = "") => ensureHttpLogs(cfg, fake.log, fake.run, 0, () => settings);
const steps = (fake) => fake.calls.map(({ args }) => args[0] === "service" ? args.slice(0, 2).join(" ") : ["configure", "remove", "acknowledge"].find((action) => args.includes(action)) ?? (args[0] === "container" ? "look" : undefined) ?? `${args[0]} ${args[0] === "inspect" ? args[1] : args.at(-1)}`);

function scenario(result = { enabled: true, changed: false, sourcePath: DEDICATED }, options = {}) {
  const calls = [];
  const messages = [];
  let recording = false;
  let starts = 0;
  const run = async (args, opts) => {
    calls.push({ args, opts });
    if (args[0] === "run" && (args.includes("configure") || args.includes("remove"))) {
      recording = args.includes("configure");
      return options.configureFailure ? failure : success(options.raw ?? JSON.stringify(result));
    }
    if (args[0] === "run" && args.includes("acknowledge")) {
      return options.acknowledgeFailure ? failure : success("{}");
    }
    if (args[0] === "inspect" && args[1] === "switchyard-http-logs") {
      if (!options.existing) return failure;
      const hash = options.stale ? "old-hash" : renderHttpLogsRotation(result.sourcePath, result.fileId).hash;
      return success(`${hash}|${options.retentionStopped ? "false" : "true"}`);
    }
    if (args[0] === "rm" && args.at(-1) === "switchyard-http-logs") return options.removeFailure ? failure : success();
    if (args[0] === "run" && args.includes("switchyard-http-logs")) return options.retentionFailure ? failure : success("container-id");
    if (args[0] === "inspect" && ["dokploy-traefik", "switchyard-traefik"].includes(args[1])) {
      const running = options.proxies?.[args[1]];
      return running === undefined ? failure : success(String(running));
    }
    if (args[0] === "restart" && options.service) return failure;
    if (args[0] === "restart") {
      starts++;
      return options.restartFails?.(recording) ? failure : success();
    }
    if (args[0] === "container" && args[1] === "inspect") return success(options.traefik?.(recording) ?? `running start-${starts}`);
    if (args[0] === "service") return success(options.service ? "task-id" : "");
    assert.fail(`Unexpected Docker operation: ${args.slice(0, 4).join(" ")}`);
  };
  return { calls, messages, run, log: (message) => messages.push(message) };
}

test("with HTTP logs off from the start, or somebody else's log, `up` changes nothing", async () => {
  for (const before of [{}, { httpLogsSource: LEGACY, httpLogsFileId: "1:2" }]) {
    const cfg = { ...defaultConfig(), httpLogs: false, ...before };
    const fake = scenario();
    assert.deepEqual(await ensure(cfg, fake, `accessLog:\n  filePath: ${LEGACY}\n`), { enabled: false, changed: false });
    assert.deepEqual(steps(fake), ["inspect switchyard-http-logs"]);
    assert.equal(cfg.httpLogsSource, "");
    assert.equal(cfg.httpLogsFileId, "");
    assert.deepEqual(fake.messages, ["HTTP logs are off."]);
  }
});

test("switching HTTP logs off stops the recording that Switchyard switched on", async () => {
  const proxies = { "dokploy-traefik": true };
  const stop = ["remove", "inspect dokploy-traefik", "inspect switchyard-traefik", "restart dokploy-traefik", "look", "look", "acknowledge", "rm switchyard-http-logs"];
  for (const [what, before, options, expected, settings] of [
    ["after `up`", { httpLogsSource: DEDICATED }, { proxies, existing: true }, stop],
    ["after `down`, which removes the container", { httpLogsSource: DEDICATED }, { proxies }, stop],
    ["when an earlier try failed", {}, { proxies, existing: true }, ["inspect switchyard-http-logs", ...stop]],
    ["after `make up` and `make down`", {}, { proxies }, stop, `accessLog:\n  filePath: "${DEDICATED}"\n`],
    ["when Traefik is a service, as on older installs", { httpLogsSource: DEDICATED }, { service: true, existing: true },
      ["remove", "inspect dokploy-traefik", "inspect switchyard-traefik", "service ps", "restart dokploy-traefik", "service ps", "service update", "acknowledge", "rm switchyard-http-logs"]],
  ]) {
    const cfg = { ...defaultConfig(), httpLogs: false, ...before };
    const fake = scenario({ enabled: true, changed: true, restartRequired: true, sourcePath: DEDICATED }, options);
    assert.deepEqual(await ensure(cfg, fake, settings), { enabled: false, changed: false }, what);
    assert.deepEqual(steps(fake), expected, what);
    assert.equal(cfg.httpLogsSource, "", what);
    assert.match(fake.messages.at(-1), /HTTP logs are off\. What was recorded before is still in \/etc\/dokploy\/traefik\/dynamic\/switchyard-access/);
  }
});

test("when HTTP logs couldn't be switched off, the next `up` tries again", async () => {
  const cfg = { ...defaultConfig(), httpLogs: false, httpLogsSource: DEDICATED };
  const failing = scenario(undefined, { configureFailure: true });
  await assert.rejects(ensure(cfg, failing), /^UserError: Traefik still records visits to your sites, .* Switchyard tries again next time\.$/);
  // After `switchyard down`, no container shows that Traefik records.
  const fake = scenario({ enabled: true, changed: true, sourcePath: DEDICATED }, { proxies: { "dokploy-traefik": true } });
  await ensure(cfg, fake);
  assert.deepEqual(steps(fake).slice(0, 4), ["remove", "inspect dokploy-traefik", "inspect switchyard-traefik", "restart dokploy-traefik"]);
  assert.equal(cfg.httpLogsSource, "");
});

test("log settings that somebody changed stay, with the container that limits their size", async () => {
  const cfg = { ...defaultConfig(), httpLogs: false, httpLogsSource: DEDICATED };
  const fake = scenario({ enabled: false, changed: false, reason: "They aren't the ones that Switchyard wrote." }, { existing: true });
  await assert.rejects(ensure(cfg, fake), (error) => error instanceof UserError &&
    error.message === "Couldn't stop Traefik from recording visits to your sites. They aren't the ones that Switchyard wrote.");
  assert.deepEqual(steps(fake), ["remove"]);
});

test("`up` says what it records when it switches HTTP logs on, and only then", async () => {
  const proxies = { "dokploy-traefik": true };
  const visits = "records each visit to your sites, with the time, the full address and the visitor's IP address.";
  const on = `HTTP logs are on: from now on, Traefik ${visits} It keeps about 20 MB in /etc/dokploy/traefik/dynamic/switchyard-access. To stop it: \`npx switchyard-cli@latest up --no-http-logs\`.`;
  const ready = `HTTP logs are ready. Nothing is recorded yet, because Traefik isn't running. Once it runs, it ${visits} If you don't want that: \`npx switchyard-cli@latest up --no-http-logs\`.`;
  for (const [what, change, traefik, expected] of [
    ["they were off", { changed: true }, { proxies }, on],
    ["an earlier `up` was cut off before it could say so", { changed: false, restartRequired: true }, { proxies }, on],
    ["Windows and macOS, without a Traefik", { changed: true }, {}, ready],
    ["Traefik is stopped", { changed: true }, { proxies: { "dokploy-traefik": false } }, ready],
    ["they were on", { changed: false }, { proxies }, `HTTP logs on (${DEDICATED}; bounded retention enabled).`],
    ["they were off, and Traefik is a service, as on older installs", { changed: true }, { service: true }, on],
    ["they were on, and Traefik is a service", { changed: false }, { service: true }, `HTTP logs on (${DEDICATED}; bounded retention enabled).`],
    ["they were on, without a Traefik", { changed: false }, {}, "HTTP logs are switched on, but nothing is recorded, because Traefik isn't running."],
    ["Dokploy's own log", { changed: true, sourcePath: LEGACY, fileId: "1:2" }, { proxies }, "Switchyard truncates Dokploy's Requests log in place above 10 MiB without keeping an archive."],
  ]) {
    const fake = scenario({ enabled: true, sourcePath: DEDICATED, ...change }, { existing: true, ...traefik });
    await ensure(defaultConfig(), fake);
    assert.equal(fake.messages.at(-1), expected, what);
  }
});

test("rotation companion is isolated and mounts only its log storage", () => {
  const plan = renderHttpLogsRotation();
  const value = (flag) => plan.runArgs[plan.runArgs.indexOf(flag) + 1];
  assert.equal(value("--network"), "none");
  assert.equal(value("--cap-drop"), "ALL");
  assert.equal(value("--security-opt"), "no-new-privileges");
  assert.equal(value("--restart"), "unless-stopped");
  assert.ok(plan.runArgs.includes("--read-only"));
  assert.equal(value("--mount"), "type=bind,source=/etc/dokploy/traefik/dynamic/switchyard-access,target=/logs");
  assert.ok(!plan.runArgs.some((arg) => arg.includes("source=/etc/dokploy/traefik/dynamic,")));
  assert.ok(!plan.runArgs.some((arg) => arg.includes("docker.sock")));
  assert.ok(plan.runArgs.includes("max-size=1m"));
  assert.ok(plan.runArgs.includes("max-file=2"));
  const source = value("-e");
  assert.ok(Buffer.byteLength(source, "utf8") < 8 * 1024, "rotation source must fit Windows argv limits");
  assert.ok(!source.includes("data:text/javascript;base64,"), "rotation must not embed the YAML parser");
  const legacy = renderHttpLogsRotation(LEGACY, "1:2");
  assert.equal(legacy.runArgs[legacy.runArgs.indexOf("--mount") + 1], `type=bind,source=${LEGACY},target=/logs/access.log`);
  assert.deepEqual(legacy.runArgs.slice(-2), ["--archive", "false"]);
  assert.notEqual(legacy.hash, renderHttpLogsRotation(LEGACY, "1:3").hash);
  assert.equal(plan.hash, renderHttpLogsRotation(DEDICATED, "1:3").hash);
  assert.notEqual(plan.hash, legacy.hash);
  assert.throws(() => renderHttpLogsRotation("/etc/dokploy/traefik/dynamic"), UserError);
});

test("an unchanged legacy file keeps its running rotation companion", async () => {
  const cfg = defaultConfig();
  const fake = scenario({ enabled: true, changed: false, sourcePath: LEGACY, fileId: "1:22" }, { existing: true });
  await ensure(cfg, fake);
  assert.deepEqual(steps(fake), ["configure", "inspect switchyard-http-logs", "inspect dokploy-traefik", "inspect switchyard-traefik", "service ps"]);
  assert.deepEqual([cfg.httpLogsSource, cfg.httpLogsFileId], [LEGACY, "1:22"]);
});

for (const platform of ["linux", "docker-desktop"]) {
  for (const sourcePath of [DEDICATED, LEGACY]) {
    test(`${platform} configures ${sourcePath === LEGACY ? "legacy" : "dedicated"} logs before enabling the dashboard reader`, async () => {
      const cfg = defaultConfig(platform);
      const result = { enabled: true, changed: false, sourcePath, ...(sourcePath === LEGACY ? { fileId: "1:22" } : {}) };
      const fake = scenario(result);
      assert.deepEqual(await ensureHttpLogs(cfg, fake.log, fake.run), result);
      assert.equal(cfg.httpLogsSource, sourcePath);
      assert.equal(cfg.httpLogsFileId, result.fileId || "");
      assert.ok(fake.calls[0].args.includes("configure"));
      assert.equal(typeof fake.calls[0].opts.input, "string");
      assert.ok(fake.calls[0].opts.input.length > 0);
      const launches = fake.calls.filter(({ args }) => args[0] === "run" && args.includes("switchyard-http-logs"));
      assert.deepEqual(launches.map(({ args }) => args), [renderHttpLogsRotation(sourcePath, result.fileId).runArgs]);
      assert.equal(fake.calls.filter(({ args }) => args[0] === "restart").length, 0);
    });
  }
}

/** Like WSL's `localhost`: when one side stops sending, the connection is over for both. */
const RELAY = `
  const node = require("node:child_process").spawn(process.execPath, process.argv.slice(1), { stdio: ["pipe", "pipe", "inherit"] });
  process.stdin.on("data", (data) => node.stdin.write(data)).on("end", () => process.exit(0));
  node.stdout.pipe(process.stdout);
  node.on("close", (code) => process.exit(code));`;

test("the helper answers on a connection that can't stay open in one direction only", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "switchyard-http-relay-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "traefik.yml"), "providers:\n  docker: {}\n");
  const fake = scenario();
  const docker = (args, opts) => {
    if (!args.includes("configure") && !args.includes("acknowledge")) return fake.run(args, opts);
    const command = args.slice(args.indexOf("node") + 1);
    assert.equal(command.at(-2), "--root");
    return run(process.execPath, ["-e", RELAY, "--", ...command.slice(0, -1), root], opts);
  };
  const cfg = defaultConfig("docker-desktop");
  const result = await ensureHttpLogs(cfg, fake.log, docker);
  assert.equal(result.enabled, true);
  assert.equal(result.changed, true);
  assert.match(await readFile(join(root, "traefik.yml"), "utf8"), /accessLog/);
});

test("Docker failing before it has read the helper gives its reason, not a crash", async () => {
  assert.equal((await run(process.execPath, ["-e", "process.exit(3)"], { input: "x".repeat(10_000_000) })).code, 3);
  const docker = async () => ({ code: 125, stdout: "", stderr: "Unable to find image 'node:22-alpine' locally\ndocker: Error response from daemon: toomanyrequests: You have reached your pull rate limit.\n\nRun 'docker run --help' for more information\n" });
  const reason = "Docker couldn't start a helper (node:22-alpine): Error response from daemon: toomanyrequests: You have reached your pull rate limit.\nSwitchyard tries again next time.";
  for (const [before, message] of [
    [{}, `HTTP logs are off for now, because ${reason}`],
    [{ httpLogs: false, httpLogsSource: DEDICATED }, `Traefik still records visits to your sites, because ${reason}`],
  ]) {
    await assert.rejects(ensureHttpLogs({ ...defaultConfig(), ...before }, () => {}, docker), (error) => error instanceof UserError && error.message === message);
  }
});

test("without the container that limits the log, Traefik doesn't record", async () => {
  for (const [what, changed, restart] of [
    ["Traefik hasn't read the new settings yet, so the sites stay up", true, []],
    ["Traefik records already", false, ["inspect dokploy-traefik", "inspect switchyard-traefik", "restart dokploy-traefik", "look", "look"]],
  ]) {
    const cfg = defaultConfig();
    const fake = scenario({ enabled: true, changed, restartRequired: true, sourcePath: DEDICATED }, { retentionFailure: true, proxies: { "dokploy-traefik": true } });
    await assert.rejects(ensure(cfg, fake), /^UserError: HTTP logs are off for now, because the container that limits their size didn't start\./);
    assert.deepEqual(steps(fake).slice(3), ["remove", ...restart, "acknowledge", "rm switchyard-http-logs"], what);
    assert.equal(cfg.httpLogs, true);
    assert.equal(cfg.httpLogsSource, "");
  }
});

test("unchanged helper and running rotation leave containers untouched", async () => {
  const cfg = defaultConfig();
  const fake = scenario(undefined, { existing: true });
  await ensureHttpLogs(cfg, fake.log, fake.run);
  assert.deepEqual(steps(fake), ["configure", "inspect switchyard-http-logs", "inspect dokploy-traefik", "inspect switchyard-traefik", "service ps"]);
});

for (const state of [{ stale: true }, { retentionStopped: true }]) {
  test(`rotation is replaced when ${state.stale ? "its spec changes" : "it stops"}`, async () => {
    const cfg = defaultConfig();
    const fake = scenario(undefined, { existing: true, ...state });
    await ensureHttpLogs(cfg, fake.log, fake.run);
    assert.deepEqual(fake.calls.slice(2, 4).map(({ args }) => args[0]), ["rm", "run"]);
    assert.equal(cfg.httpLogsSource, DEDICATED);
  });
}

test("unsupported operator configuration remains intact and leaves reader access off", async () => {
  const cfg = { ...defaultConfig(), httpLogsSource: DEDICATED };
  const result = { enabled: false, changed: false, reason: "existing accessLog uses an unsupported path" };
  const fake = scenario(result);
  assert.deepEqual(await ensureHttpLogs(cfg, fake.log, fake.run), result);
  assert.equal(fake.calls.length, 1);
  assert.equal(cfg.httpLogsSource, "");
  assert.match(fake.messages.join("\n"), /HTTP logs off/);
});

test("invalid helper responses cannot enable the reader or launch retention", async () => {
  for (const raw of ["broken JSON", "null", "{}", "[]", JSON.stringify({ enabled: 1, changed: false }), JSON.stringify({ enabled: true, changed: "false", sourcePath: DEDICATED }), JSON.stringify({ enabled: true, changed: false, sourcePath: "/etc" }), JSON.stringify({ enabled: true, changed: false, sourcePath: LEGACY, fileId: "untrusted" }), JSON.stringify({ enabled: true, changed: false, sourcePath: DEDICATED, restartRequired: "false" })]) {
    const cfg = { ...defaultConfig(), httpLogsSource: DEDICATED, httpLogsFileId: "1:2" };
    const fake = scenario(undefined, { raw });
    await assert.rejects(ensureHttpLogs(cfg, fake.log, fake.run), /Invalid HTTP log helper result/);
    assert.equal(cfg.httpLogsSource, "");
    assert.equal(cfg.httpLogsFileId, "");
    assert.equal(fake.calls.length, 1);
  }
});

for (const options of [{ configureFailure: true }, { retentionFailure: true }, { existing: true, stale: true, removeFailure: true }]) {
  test(`HTTP log ${Object.keys(options).at(-1)} cannot enable reader access or reveal operator secrets`, async () => {
    const cfg = { ...defaultConfig(), httpLogsSource: DEDICATED };
    const fake = scenario(undefined, options);
    await assert.rejects(ensureHttpLogs(cfg, fake.log, fake.run), (error) => {
      assert.ok(error instanceof UserError);
      assert.ok(!error.message.includes("private-operator-secret"));
      return true;
    });
    assert.equal(cfg.httpLogsSource, "");
    assert.ok(!fake.messages.join("\n").includes("private-operator-secret"));
    assert.equal(fake.calls.filter(({ args }) => args[0] === "restart").length, 0);
  });
}

for (const pending of [false, true]) {
  test(`${pending ? "pending restart" : "changed config"} restarts only running proxies and acknowledges after success`, async () => {
    const cfg = defaultConfig();
    const fake = scenario({ enabled: true, changed: !pending, restartRequired: pending, sourcePath: DEDICATED }, { existing: true, proxies: { "dokploy-traefik": true, "switchyard-traefik": false } });
    await ensure(cfg, fake);
    assert.deepEqual(fake.calls.filter(({ args }) => args[0] === "restart").map(({ args }) => args), [["restart", "-t", "3", "dokploy-traefik"]]);
    const acknowledged = fake.calls.findIndex(({ args }) => args.includes("acknowledge"));
    assert.ok(acknowledged > fake.calls.findIndex(({ args }) => args[0] === "restart"));
    assert.equal(cfg.httpLogsSource, DEDICATED);
  });
}

test("when Traefik doesn't stay up with HTTP logs, it gets its old settings back", async () => {
  let starts = 0;
  for (const [what, options] of [
    ["Docker starts it again and again", { traefik: (recording) => recording ? `running start-${++starts}` : "running start" }],
    ["Docker waits before the next start", { traefik: (recording) => recording ? "restarting start" : "running start" }],
    ["it can't start", { traefik: (recording) => recording ? "exited start" : "running start", restartFails: (recording) => recording }],
  ]) {
    const cfg = defaultConfig();
    const fake = scenario({ enabled: true, changed: true, restartRequired: true, sourcePath: DEDICATED }, { existing: true, proxies: { "dokploy-traefik": true }, ...options });
    await assert.rejects(ensure(cfg, fake), (error) => error instanceof UserError &&
      error.message === "HTTP logs are off, because Traefik didn't keep running with them. Its old settings are back, and it runs again. To try once more: `switchyard up --http-logs`.", what);
    assert.deepEqual(steps(fake).filter((step) => !["look", "service ps"].includes(step)).slice(4), ["restart dokploy-traefik", "remove", "restart dokploy-traefik", "acknowledge", "rm switchyard-http-logs"], what);
    assert.equal(cfg.httpLogsSource, "", what);
    assert.equal(cfg.httpLogs, false, "The next `up` would take the sites down again.");
  }
});

test("when Traefik doesn't restart properly without HTTP logs either, `up` says so and tries again next time", async () => {
  for (const [what, options] of [
    ["it doesn't stay up", { traefik: () => "restarting start" }],
    ["the old one keeps running, and recording", { traefik: () => "running start", restartFails: () => true }],
  ]) {
    for (const httpLogs of [true, false]) {
      const cfg = { ...defaultConfig(), httpLogs, httpLogsSource: DEDICATED };
      const fake = scenario({ enabled: true, changed: true, sourcePath: DEDICATED }, { existing: true, proxies: { "dokploy-traefik": true }, ...options });
      await assert.rejects(ensure(cfg, fake), (error) => error instanceof UserError &&
        error.message === "Traefik, which serves your sites, didn't restart properly. `docker logs dokploy-traefik` says why.", what);
      const after = steps(fake).slice(steps(fake).indexOf("remove"));
      assert.ok(!after.includes("acknowledge") && !after.some((step) => step.startsWith("rm")), `${what}: ${after}`);
      assert.equal(cfg.httpLogs, httpLogs, "Traefik's problem isn't the HTTP logs, so the setting stays.");
    }
  }
});

test("failed restart acknowledgement does not enable the dashboard reader", async () => {
  const cfg = defaultConfig();
  const fake = scenario({ enabled: true, changed: true, restartRequired: true, sourcePath: DEDICATED }, { existing: true, proxies: { "dokploy-traefik": true }, acknowledgeFailure: true });
  await assert.rejects(ensure(cfg, fake), UserError);
  assert.equal(cfg.httpLogsSource, "");
});
