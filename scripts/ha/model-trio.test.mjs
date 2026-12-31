import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { profileFor } from "./enroll.mjs";
import { createModels } from "./model-trio.mjs";

// Neither side uses real files, sockets, SSH or process control.
function setup() {
  const pairId = randomUUID(), controls = [], requests = [], hosts = {};
  const ids = { windows: randomUUID(), mac: randomUUID() };
  for (const [name, peer] of [["windows", "mac"], ["mac", "windows"]]) {
    const windows = name === "windows", root = join("fixtures", name);
    const installer = join(root, "runtime", "scripts", "cluster", "install.mjs");
    const pair = { id: pairId, device: { id: ids[peer] }, pin: peer, epoch: randomUUID() };
    const workload = profileFor({ pair, windows, connectTo: "macmini", mirrors: true });
    const files = {
      "device.json": { id: ids[name] }, "pair.json": { pair, paused: false },
      [join("pairs", pair.epoch, "workloads.json")]: workload,
      "model-host.json": { model: "switchyard-small", slots: 1, port: 19080,
        sha256: "74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db",
        backend: windows ? "llama.cpp-win-x86_64-nvidia-cuda12-avx2-1.0.0" : "llama.cpp-mac-arm64-apple-metal-advsimd-1.0.0" },
      "companion-install.json": { owner: "com.switchyard.linked-computers",
        files: { [installer]: createHash("sha256").update(name).digest("hex") } },
    };
    const host = hosts[name] = {
      root, files, workload, cert: name, platform: windows ? "win32" : "darwin", up: true,
      read(path) {
        if (path === installer) return name;
        return JSON.stringify(files[path.slice(root.length + 1)]);
      },
      control(action) {
        controls.push([name, action]);
        host.up = action === "restart";
        if (host.interrupt && !host.up) throw Error("lost the stop response");
        return 0;
      },
      async http(port, raw, headers) {
        if (!host.up) {
          assert.equal(headers, undefined);
          if (host.stillRunning === port) return { body: {} };
          throw Object.assign(Error(), { code: host.failure ?? "ECONNREFUSED" });
        }
        if (port === 19080) assert.equal(headers, undefined);
        else {
          assert.equal(port, 49632);
          assert.equal(headers.authorization, "Bearer " + workload.inference.token);
        }
        const side = hosts[peer].up ? "remote" : "local", model = "switchyard-small";
        if (!raw) return { side, body: { data: [{ id: host.alias ?? model }] } };
        const body = JSON.parse(raw);
        requests.push(name);
        assert.equal(body.model, model);
        assert.equal(body.messages.length, 1);
        assert.equal(body.tools, undefined);
        const message = { role: "assistant", content: host.answer ?? "Paris." };
        return { side: host.route ?? side, body: { model, id: host.completionId ?? "chatcmpl-" + randomUUID(),
          object: "chat.completion", created: host.created ?? Math.floor(Date.now() / 1000), choices: [{ message }] } };
      },
    };
  }
  return { ...hosts, controls, requests, models: createModels({}, hosts) };
}

for (const [host, survivor] of [["mac", "windows"], ["windows", "mac"]]) {
  test(host + " outage proves a new completion on " + survivor + " and fails back to the exact peer", async () => {
    const { models, controls, requests } = setup();
    const before = await models.check(survivor);
    await models.stop(host);
    await assert.rejects(models.stop(survivor));
    await assert.rejects(models.restore(survivor));
    const outage = await models.check(survivor, "local");
    const after = await models.restore(host);
    await models.restore(host);
    const proof = [before, outage, after];
    assert.deepEqual(proof.map(p => p.servedBy), [host, survivor, host]);
    assert.deepEqual(proof.map(p => p.side), ["remote", "local", "remote"]);
    assert.equal(new Set(proof.map(p => p.completionId)).size, 3);
    assert(proof.every(p => p.verified && p.elapsedMs >= 0 && p.survivor === survivor));
    assert.doesNotMatch(JSON.stringify(proof), /Paris|Bearer|token|authorization/);
    assert.deepEqual(requests, [survivor, survivor, survivor]);
    assert.deepEqual(controls, [[host, "stop"], [host, "restart"]]);
  });
}
test("mismatched enrollment, unavailable model or modified installer prevents both controls", async () => {
  for (const change of [
    host => { host.files["pair.json"].paused = true; },
    host => { host.files["pair.json"].pair.pin = "another Mac"; },
    host => { host.workload.inference.port++; },
    host => { host.workload.apps.pop(); },
    host => { host.files["model-host.json"].sha256 = "other"; },
    host => { host.files["companion-install.json"].files = {}; },
    host => { host.alias = "foreign"; },
  ]) {
    const { windows, controls, requests, models } = setup();
    change(windows);
    await assert.rejects(models.stop("mac"));
    assert.deepEqual(controls, []);
    assert.deepEqual(requests, []);
  }
});
test("identity changes between checks fence control even when the new profile is otherwise valid", async () => {
  const { mac, models, controls } = setup();
  await models.check("mac");
  mac.workload.inference.token = "x".repeat(43);
  await assert.rejects(models.stop("windows"));
  assert.deepEqual(controls, []);
});
test("readiness cannot substitute for a new response from the expected machine", async () => {
  const { windows, models, requests } = setup();
  windows.completionId = (await models.check("windows")).completionId;
  await assert.rejects(models.check("windows"), /repeated/);
  windows.completionId = undefined;
  windows.created = 1;
  await assert.rejects(models.check("windows"), /chat failed/);
  windows.created = undefined;
  windows.route = "local";
  await assert.rejects(models.check("windows"), /chat failed/);
  windows.route = undefined;
  windows.answer = windows.workload.inference.token;
  await assert.rejects(models.check("windows"), { message: "Trial model chat failed on windows (expected remote)." });
  assert.equal(requests.length, 5);
});
test("only one companion can be stopped even when both calls start together", async () => {
  const { models, controls } = setup();
  const stopping = models.stop("mac");
  await assert.rejects(models.stop("windows"), /in progress/);
  await stopping;
  await models.restore("mac");
  assert.deepEqual(controls, [["mac", "stop"], ["mac", "restart"]]);
});
test("ambiguous stop or unconfirmed outage automatically restores the same host", async () => {
  for (const cause of [{ interrupt: true }, { stillRunning: 19080 }, { stillRunning: 49632 }, { failure: "ETIMEDOUT" }]) {
    const { mac, models, controls } = setup();
    Object.assign(mac, cause);
    await assert.rejects(models.stop("mac"), /stop failed/);
    assert(mac.up);
    await models.restore("mac");
    assert.deepEqual(controls, [["mac", "stop"], ["mac", "restart"]]);
  }
});
