import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { basename } from "node:path";
import test from "node:test";
import { createModelHost } from "./model-host.mjs";

const config = {
  model: "switchyard-small", port: 19080, slots: 1,
  backend: "llama.cpp-mac-arm64-apple-metal-advsimd-2.83.0",
  sha256: "74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db",
};

// No filesystem, network or actual subprocesses, even on an enrolled machine.
function fixture(t, overrides = {}) {
  const children = [];
  const host = createModelHost(config, {
    platform: "darwin",
    verify: async () => true,
    available: async () => true,
    ready: async () => true,
    spawn(binary, args, options) {
      const child = Object.assign(new EventEmitter(), { binary, args, options, kills: [] });
      child.kill = signal => {
        child.kills.push(signal ?? "SIGTERM");
        queueMicrotask(() => child.emit("close"));
      };
      children.push(child);
      return child;
    },
    ...overrides,
  });
  t.after(() => host.close());
  return { host, children };
}

test("an untrusted configuration cannot set a command, unverified artifact, alias, remote host or port", () => {
  for (const invalid of [{ backend: "../other" }, { backend: config.backend + "/other" },
    { sha256: "0".repeat(64) }, { port: 8080 }, { slots: 3 }, { model: "alias" }]) {
    assert.throws(() => createModelHost({ ...config, ...invalid }, { platform: "darwin" }), /Invalid local model/);
  }
});

test("concurrent ticks launch one offline, loopback-only model and shutdown is final", async t => {
  const { host, children } = fixture(t);
  const [a,b] = await Promise.all([host.tick(), host.tick()]);
  assert.deepEqual(a, b);
  assert.deepEqual(a, { port: 19080, model: config.model, slots: 1, running: true, online: true, problem: "" });
  await host.tick();
  assert.equal(children.length, 1);
  const [{ binary, args, options, kills }] = children;
  assert.equal(basename(binary), "llama-server");
  const argument = flag => args[args.indexOf(flag) + 1];
  assert.equal(argument("--host"), "127.0.0.1");
  assert.equal(argument("--port"), "19080");
  assert.equal(argument("--alias"), config.model);
  assert.equal(basename(argument("--model")), "qwen2.5-0.5b-instruct-q4_k_m.gguf");
  assert(args.includes("--offline") && args.includes("--no-webui"));
  assert.equal(options.windowsHide, true);
  assert.equal(options.stdio, "ignore");
  assert.deepEqual(Object.keys(options.env).sort(), ["HOME", "PATH"]);
  await Promise.all([host.close(), host.close()]);
  assert.deepEqual(kills, ["SIGTERM"]);
  assert.equal((await host.tick()).running, false);
  assert.equal(host.status().online, false);
  assert.equal(children.length, 1);
});

test("a failed digest or existing listener prevents spawning and probing another server", async t => {
  for (const key of ["verify", "available"]) {
    let probes = 0;
    const { host, children } = fixture(t, { [key]: async () => false, ready: () => ++probes });
    const status = await host.tick();
    assert.equal(status.online, false);
    assert(status.problem);
    assert.equal(probes, 0);
    assert.equal(children.length, 0);
  }
});

test("a child crash clears readiness immediately and repeated ticks back off", async t => {
  const { host, children } = fixture(t);
  await host.tick();
  children[0].emit("error", new Error("private path"));
  children[0].emit("close", 1);
  assert.equal(host.status().online, false);
  assert.doesNotMatch(host.status().problem, /private path/);
  await host.tick();
  assert.equal(children.length, 1);
  await host.close();
  assert.deepEqual(children[0].kills, []);
});

test("closing during verification prevents a late launch", async t => {
  const { host, children } = fixture(t, {
    verify: async (_, signal) => { await once(signal, "abort"); return true; },
  });
  const pending = host.tick();
  await host.close();
  assert.equal((await pending).online, false);
  assert.equal(children.length, 0);
});

test("closing during readiness stops the process and rejects the late ready signal", async t => {
  const started = Promise.withResolvers();
  const { host, children } = fixture(t, {
    ready: async signal => { started.resolve(); await once(signal, "abort"); return true; },
  });
  const pending = host.tick();
  await started.promise;
  await host.close();
  assert.equal((await pending).online, false);
  assert.deepEqual(children[0].kills, ["SIGTERM"]);
  assert.equal(host.status().running, false);
});
