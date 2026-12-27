import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import * as url from "node:url";
import { runInNewContext } from "node:vm";
import ts from "typescript";

// Use the real log -> Orchestrator -> Electron listeners. Substitute only the
// native surfaces and the startup work, with no engine, installer or file writes.
const scripts = ["logging", "tray", "url-policy", "orchestrator", "index"].map((name) => {
  const source = readFileSync(new URL(`../src/main/${name}.ts`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  return [name, outputText];
});

async function desktop() {
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true, requestSingleInstanceLock: () => true, whenReady: async () => {},
    getPath: () => ".", getLoginItemSettings: () => ({}), setLoginItemSettings() {}, setAppUserModelId() {},
  });
  const autoUpdater = new EventEmitter();
  const ipc = {}, sent = [], file = [], dashboards = [];
  const state = { app, autoUpdater, ipc, sent, file, dashboards };
  const contents = Object.assign(new EventEmitter(), {
    isDestroyed: () => !!contents.destroyed,
    session: { setPermissionCheckHandler() {}, setPermissionRequestHandler() {} },
    setWindowOpenHandler() {}, send: (...args) => sent.push(args),
  });
  const electron = {
    app, autoUpdater, session: {}, dialog: { showMessageBoxSync: () => 0 },
    ipcMain: { handle: (id, handler) => { ipc[id] = handler; } },
    nativeImage: { createFromPath() {} }, Menu: { setApplicationMenu() {}, buildFromTemplate() {} },
    Tray: class extends EventEmitter {
      constructor() { super(); state.tray = this; }
      isDestroyed() { return !!this.destroyed; }
      setToolTip() { assert.ok(!this.destroyed); }
      setContextMenu() { assert.ok(!this.destroyed); }
    },
    BrowserWindow: class extends EventEmitter {
      constructor() { super(); state.win = this; }
      isDestroyed() { return !!this.destroyed; }
      get webContents() { assert.ok(!this.destroyed); return contents; }
      isVisible() { assert.ok(!this.destroyed); return !!this.visible; }
      show() { this.visible = true; }
      hide() { this.visible = false; }
      focus() {}
      isMinimized() { return false; }
      async loadFile(file) { contents.mainFrame = { url: url.pathToFileURL(file).href }; }
      async loadURL(target) { dashboards.push(target); }
    },
  };
  const modules = {
    electron, "node:path": path, "node:url": url, "node:events": { EventEmitter },
    "node:fs": { mkdirSync() {}, appendFileSync: (_, line) => file.push(line) },
    "./prereqs.js": { augmentPath() {} }, "./settings.js": { loadSettings: () => ({}) },
    "./autologin.js": { establishDashboardSession: async () => true },
    "./updater.js": { initUpdater: (leave) => { state.leave = leave; } },
  };
  for (const [name, script] of scripts) {
    const exports = {};
    runInNewContext(script, {
      exports, __dirname: ".", URL, process: { platform: "win32", env: {}, argv: [] },
      require: (id) => modules[id] ?? {},
    });
    modules[`./${name}.js`] = exports;
    if (name === "orchestrator") exports.Orchestrator.prototype.run = function () { state.orch = this; };
  }
  await setImmediate();
  return { ...state, contents, ...modules["./logging.js"] };
}

test("late updater logs survive renderer, tray and window destruction without touching native UI", async () => {
  const { win, contents, tray, log, recentLogs, orch, sent, file, ipc, leave } = await desktop();
  const event = { senderFrame: contents.mainFrame };
  assert.equal(ipc.getState(event).phase, "boot");
  log("checking");
  assert.equal(sent[0][0], "state");
  assert.match(sent[0][1].logTail.at(-1), /checking/);
  contents.destroyed = true;
  assert.equal(ipc.getState(event), null);
  assert.equal(await leave(), false);
  log("contents gone");
  win.destroyed = tray.destroyed = true;
  orch.emit("state", { phase: "error" });
  log("window gone");
  win.emit("closed");
  log("updater: quitting");
  assert.equal(sent.length, 1);
  assert.match(file.at(-1), /updater: quitting/);
  assert.deepEqual([...recentLogs()], file.map((line) => line.trimEnd()));
  assert.doesNotMatch(file.join(""), /listener failed/);
});

test("a send racing destruction is harmless, but a live renderer error still surfaces", async () => {
  const { contents, orch } = await desktop();
  contents.send = () => { throw Error("bad payload"); };
  assert.throws(() => orch.emit("state", { phase: "starting" }), /bad payload/);
  contents.send = () => { contents.destroyed = true; throw Error("Object has been destroyed"); };
  orch.emit("state", { phase: "error" });
});

test("quit suppresses sends, Keep editing resumes them, and a hidden error still surfaces", async () => {
  const { app, autoUpdater, win, contents, sent, log, orch } = await desktop();
  app.emit("before-quit", {});
  log("quitting");
  assert.equal(sent.length, 0);
  contents.emit("will-prevent-unload", {});
  win.emit("close", { preventDefault() {} });
  assert.equal(win.visible, false);
  orch.emit("state", { phase: "error" });
  assert.equal(win.visible, true);
  autoUpdater.emit("before-quit-for-update");
  log("installing");
  assert.equal(sent.length, 1);
});

test("dashboard navigation and update confirmation stop if the window closes mid-await", async () => {
  const { win, orch, leave, dashboards } = await desktop();
  orch.emit("ready", { cfg: {}, dashboardUrl: "http://127.0.0.1" });
  const leaving = leave();
  win.emit("closed");
  assert.equal(await leaving, false);
  await setImmediate();
  assert.deepEqual(dashboards, []);
});

test("a live window still loads the dashboard and only the status view receives state", async () => {
  const { win, orch, leave, dashboards, sent } = await desktop();
  const dashboardUrl = "http://127.0.0.1";
  orch.emit("ready", { cfg: {}, dashboardUrl });
  await setImmediate();
  assert.deepEqual(dashboards, [dashboardUrl]);
  orch.emit("state", { phase: "ready" });
  assert.equal(sent.length, 0);
  const load = win.loadFile;
  win.loadFile = async () => { throw Error("ERR_ABORTED"); };
  assert.equal(await leave(), false);
  win.loadFile = load;
  assert.equal(await leave(), true);
  orch.emit("state", { phase: "ready" });
  assert.equal(sent.length, 1);
});

test("a broken log subscriber cannot interrupt other listeners or recurse", async () => {
  const { onLog, log, file } = await desktop();
  const received = [];
  onLog(() => { throw Error("private payload"); });
  onLog((line) => received.push(line));
  log("still starting");
  assert.equal(received.length, 1);
  assert.match(received[0], /still starting/);
  assert.match(file.at(-1), /listener failed/);
  assert.doesNotMatch(file.join(""), /private payload/);
});
