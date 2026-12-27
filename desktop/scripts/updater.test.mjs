import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const { outputText } = ts.transpileModule(readFileSync(new URL("../src/main/updater.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});

function updater(checkForUpdates, { platform = "win32", response = 0, leave = true, packaged = true } = {}) {
  const app = Object.assign(new EventEmitter(), { isPackaged: packaged, getVersion: () => "1.1.0" });
  const native = new EventEmitter();
  const state = { checks: 0, prompts: [], leaves: 0, installs: 0, logs: [] };
  const autoUpdater = Object.assign(new EventEmitter(), {
    checkForUpdates() { state.checks++; return checkForUpdates(); },
    quitAndInstall() { state.installs++; },
  });
  const dialog = {
    async showMessageBox(options) {
      state.prompts.push(options);
      if (response instanceof Error) throw response;
      return { response };
    },
  };
  const modules = {
    "node:events": { once }, electron: { app, autoUpdater: native, dialog },
    "electron-updater": { autoUpdater }, "./logging.js": { log: (line) => state.logs.push(line) },
  };
  const exports = {};
  runInNewContext(outputText, {
    exports, require: (id) => modules[id], process: { platform }, AbortController, AbortSignal,
    setInterval: (cb) => { state.tick = cb; }, clearInterval: () => { state.tick = undefined; },
  });
  exports.initUpdater(async () => { state.leaves++; return leave; });
  return { state, app, native, autoUpdater, check: exports.checkForUpdatesInteractive };
}

const current = (version) => ({ isUpdateAvailable: false, updateInfo: { version } });
const available = (downloadPromise = Promise.resolve([])) =>
  ({ isUpdateAvailable: true, updateInfo: { version: "1.2.0" }, downloadPromise });

test("tray joins the startup check and honors a current, older or ineligible release", async () => {
  for (const version of ["1.1.0", "0.2.0", "1.2.0"]) {
    const { state, check } = updater(async () => current(version));
    await Promise.all([check(), check()]);
    assert.equal(state.checks, 1);
    assert.equal(state.prompts.length, 1);
    assert.match(state.prompts[0].message, /No update available.*1\.1\.0/);
    assert.equal(state.installs, 0);
  }
});

test("unavailable feed, failed check and failed download warn without exposing provider errors", async () => {
  const failure = new Error("private-fixture");
  for (const result of [() => null, () => Promise.reject(failure), () => available(Promise.reject(failure)), () => available(null)]) {
    const { state, autoUpdater, check } = updater(result);
    assert.equal(autoUpdater.logger, null);
    assert.equal(autoUpdater.disableWebInstaller, true);
    autoUpdater.emit("error", failure);
    await check();
    assert.equal(state.prompts.length, 1);
    assert.equal(state.prompts[0].type, "warning");
    assert.doesNotMatch(JSON.stringify(state), /private-fixture/);
    assert.equal(state.installs, 0);
  }
});

test("automatic download failure is quiet, a manual retry succeeds and only one installer starts", async () => {
  let failed = false;
  const { state, check } = updater(async () => {
    if (failed) return available();
    failed = true;
    return available(Promise.reject(new Error("offline")));
  });
  await setImmediate();
  assert.equal(state.prompts.length, 0);
  await Promise.all([check(), check()]);
  assert.equal(state.checks, 2);
  assert.equal(state.prompts.length, 1);
  assert.equal(state.leaves, 1);
  assert.equal(state.installs, 1);
});

test("Later, a cancelled page unload or a failed dialog never requests a restart", async () => {
  for (const options of [{ response: 1 }, { leave: false }, { response: Error("private-fixture") }]) {
    const { check, state } = updater(() => available(), options);
    await check();
    state.tick();
    await setImmediate();
    if (!(options.response instanceof Error)) assert.equal(state.prompts.length, 1);
    assert.equal(state.installs, 0);
    assert.doesNotMatch(JSON.stringify(state), /private-fixture/);
  }
});

test("no prompts after shutdown, and development builds never check", async () => {
  const { app, state, check } = updater(() => available());
  app.emit("will-quit");
  await check();
  await setImmediate();
  assert.equal(state.prompts.length, 0);
  assert.equal(state.tick, undefined);
  const dev = updater(() => available(), { packaged: false });
  await dev.check();
  assert.equal(dev.state.checks, 0);
  assert.match(dev.state.prompts[0].message, /packaged/);
});

test("Mac waits for Squirrel to accept the ZIP and handles native rejection", async () => {
  for (const ok of [true, false]) {
    const { check, state, native } = updater(() => available(), { platform: "darwin" });
    const outcome = check();
    await setImmediate();
    assert.equal(state.prompts.length, 0);
    if (ok) native.emit("update-downloaded");
    else native.emit("error", Error("bad signature"));
    await outcome;
    assert.equal(state.installs, ok ? 1 : 0);
    assert.equal(state.prompts[0].type, ok ? "info" : "warning");
    assert.equal(native.listenerCount("update-downloaded"), 0);
  }
});
