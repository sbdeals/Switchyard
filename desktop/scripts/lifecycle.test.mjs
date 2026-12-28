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
const scripts = ["logging", "settings", "tray", "url-policy", "orchestrator", "index"].map((name) => {
  const source = readFileSync(new URL(`../src/main/${name}.ts`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  return [name, outputText];
});

async function desktop({ preferences, platform = "win32", writable = true, argv = [] } = {}) {
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true, requestSingleInstanceLock: () => true, whenReady: async () => {},
    getPath: () => ".", getLoginItemSettings: () => ({}), setLoginItemSettings() {}, setAppUserModelId() {},
  });
  const autoUpdater = new EventEmitter();
  const ipc = {}, sent = [], file = [], dashboards = [];
  const updates = { preferences, channels: [], errors: [] };
  const state = { app, autoUpdater, ipc, sent, file, dashboards, watchers: [], notifications: [], signIns: [], updates };
  const contents = Object.assign(new EventEmitter(), {
    isDestroyed: () => !!contents.destroyed,
    getURL: () => contents.mainFrame.url,
    session: {
      setPermissionCheckHandler(handler) { this.check = handler; },
      setPermissionRequestHandler(handler) { this.request = handler; },
    },
    setWindowOpenHandler() {}, send: (...args) => sent.push(args),
  });
  const electron = {
    app, autoUpdater, session: {}, dialog: {
      showMessageBoxSync: () => 0,
      showMessageBox: async (options) => {
        updates.prompt = options;
        return { response: updates.response ?? options.defaultId };
      },
      showErrorBox: (_, message) => updates.errors.push(message),
    },
    Notification: class extends EventEmitter {
      static isSupported() { return true; }
      show() { state.notifications.push(this); }
      close() { this.closed = true; }
    },
    ipcMain: { handle: (id, handler) => { ipc[id] = handler; } },
    nativeImage: { createFromPath() {} }, Menu: { setApplicationMenu() {}, buildFromTemplate: (menu) => menu },
    Tray: class extends EventEmitter {
      constructor() { super(); state.tray = this; }
      isDestroyed() { return !!this.destroyed; }
      setToolTip() { assert.ok(!this.destroyed); }
      setContextMenu(menu) { assert.ok(!this.destroyed); this.menu = menu; }
    },
    BrowserWindow: class extends EventEmitter {
      constructor(options) { super(); state.win = this; state.opened = options.show; }
      isDestroyed() { return !!this.destroyed; }
      get webContents() { assert.ok(!this.destroyed); return contents; }
      isVisible() { assert.ok(!this.destroyed); return !!this.visible; }
      isFocused() { assert.ok(!this.destroyed); return !!this.focused; }
      show() { this.visible = true; }
      hide() { this.visible = false; }
      focus() { this.focused = true; }
      isMinimized() { return false; }
      async loadFile(file) { contents.mainFrame = { url: url.pathToFileURL(file).href }; }
      async loadURL(target) { contents.mainFrame = { url: target }; dashboards.push(target); }
    },
  };
  const modules = {
    electron, "node:path": path, "node:url": url, "node:events": { EventEmitter },
    "node:fs": {
      mkdirSync() {}, appendFileSync: (_, line) => file.push(line),
      existsSync: () => updates.preferences != null, readFileSync: () => updates.preferences,
      writeFileSync: (name, value) => {
        if (!writable || path.basename(name) !== "desktop.json") throw Error("read only");
        updates.preferences = value;
      },
    },
    "../../../cli/src/core/config.js": { configPath: () => "config.json" },
    "./prereqs.js": { augmentPath() {} },
    "./autologin.js": { establishDashboardSession: async () => { state.signIns.push(true); return true; } },
    "./approvals.js": { watchApprovals: (_, dashboardUrl, notify) => {
      const watcher = { dashboardUrl, notify, stopped: false };
      state.watchers.push(watcher);
      return () => { watcher.stopped = true; };
    } },
    "./updater.js": {
      initUpdater: (leave, channel) => { state.leave = leave; updates.channels.push(channel); },
      setUpdateChannel: (channel) => updates.channels.push(channel),
    },
  };
  for (const [name, script] of scripts) {
    const exports = {};
    runInNewContext(script, {
      exports, __dirname: ".", URL, process: { platform, env: {}, argv },
      require: (id) => modules[id] ?? {},
    });
    modules[`./${name}.js`] = exports;
    if (name === "orchestrator") exports.Orchestrator.prototype.run = function (opts) { state.orch = this; state.run = opts; };
  }
  await setImmediate();
  return { ...state, contents, ...modules["./logging.js"] };
}

test("--agent opens the signed-in local Agent once and leaves two-step verification intact", async () => {
  const dashboardUrl = "http://127.0.0.1:3101";
  for (const needsOwner of [false, true]) {
    const { app, orch, run, dashboards, opened, signIns, watchers, win } =
      await desktop({ argv: ["--hidden", "--agent", "https://external.invalid/"] });
    assert.equal(run.agent, true);
    assert.equal(opened, true);
    orch.emit("ready", { cfg: {}, dashboardUrl, needsOwner });
    await setImmediate();
    assert.equal(signIns.length, needsOwner ? 0 : 1);
    assert.equal(watchers[0].dashboardUrl, dashboardUrl);
    assert.deepEqual(dashboards, [dashboardUrl + "/agent"]);
    app.emit("second-instance", {}, ["--agent", "https://external.invalid/"]);
    assert.equal(win.focused, true);
    assert.equal(dashboards.length, 1);
    orch.emit("ready", { cfg: {}, dashboardUrl, needsOwner });
    await setImmediate();
    assert.deepEqual(dashboards, [dashboardUrl + "/agent", dashboardUrl]);
  }
});

test("normal launches ignore other arguments and second launches preserve the current page", async () => {
  const { app, orch, run, dashboards, opened, win } = await desktop({ argv: ["--hidden", "--agent=https://external.invalid/"] });
  const dashboardUrl = "http://127.0.0.1:3101";
  assert.equal(run.agent, false);
  assert.equal(opened, false);
  orch.emit("ready", { cfg: {}, dashboardUrl });
  await setImmediate();
  app.emit("second-instance", {}, ["--agent"]);
  assert.equal(win.focused, true);
  assert.deepEqual(dashboards, [dashboardUrl]);
});

test("Windows tray confirms Beta, preserves login settings across restarts and restores Stable immediately", async () => {
  const { tray, updates } = await desktop({ preferences: '{"openAtLogin":false}' });
  const channel = (tray) => tray.menu.find((item) => item.label?.startsWith("Update channel"));
  assert.equal(channel(tray).label, "Update channel (Stable)");
  assert.equal(channel(tray).submenu[0].checked, true);
  channel(tray).submenu[1].click();
  await setImmediate();
  assert.equal(updates.prompt.type, "warning");
  assert.equal(updates.prompt.buttons[updates.prompt.defaultId], "Cancel");
  assert.deepEqual(updates.channels, ["stable"]);
  assert.equal(channel(tray).submenu[0].checked, true);
  updates.response = 0;
  channel(tray).submenu[1].click();
  await setImmediate();
  assert.equal(channel(tray).label, "Update channel (Beta)");
  assert.deepEqual(updates.channels, ["stable", "beta"]);
  assert.deepEqual(JSON.parse(updates.preferences), { openAtLogin: false, updateChannel: "beta" });

  const again = await desktop({ preferences: updates.preferences });
  assert.equal(channel(again.tray).submenu[1].checked, true);
  channel(again.tray).submenu[0].click();
  assert.deepEqual(again.updates.channels, ["beta", "stable"]);
  assert.equal(JSON.parse(again.updates.preferences).updateChannel, "stable");
  assert.equal(channel((await desktop({ platform: "darwin" })).tray), undefined);
});

test("missing, invalid and unwritable preferences cannot opt into Beta", async () => {
  for (const preferences of [undefined, "bad json", '{"updateChannel":"alpha"}', '{"updateChannel":true}']) {
    const { tray, updates } = await desktop({ preferences, writable: false });
    updates.response = 0;
    tray.menu.find((item) => item.label === "Update channel (Stable)").submenu[1].click();
    await setImmediate();
    assert.deepEqual(updates.channels, ["stable"]);
    assert.equal(updates.errors.length, 1);
    assert.equal(updates.preferences, preferences);
  }
});

test("late updater logs survive renderer, tray and window destruction without touching native UI", async () => {
  const { win, contents, tray, log, recentLogs, orch, sent, file, ipc, leave } = await desktop();
  const event = { senderFrame: contents.mainFrame };
  assert.equal(ipc.getState(event).phase, "boot");
  log("checking");
  assert.equal(sent[0][0], "state");
  assert.match(sent[0][1].logTail.at(-1), /checking/);
  contents.destroyed = true;
  assert.equal(ipc.getState(event), null);
  assert.equal(await leave(() => true), false);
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
  const { win, orch, leave, dashboards, watchers } = await desktop();
  orch.emit("ready", { cfg: {}, dashboardUrl: "http://127.0.0.1" });
  const leaving = leave(() => true);
  win.emit("closed");
  assert.equal(await leaving, false);
  await setImmediate();
  assert.deepEqual(dashboards, []);
  assert.deepEqual(watchers, []);
});

test("a channel change during restart navigation returns to the ready dashboard", async () => {
  const { orch, leave, dashboards } = await desktop();
  const dashboardUrl = "http://127.0.0.1:3001";
  orch.emit("ready", { cfg: {}, dashboardUrl });
  await setImmediate();
  let current = true;
  const leaving = leave(() => current);
  current = false;
  assert.equal(await leaving, false);
  assert.deepEqual(dashboards, [dashboardUrl, dashboardUrl]);
});

test("clicking an approval opens Agent activity and a stopped dashboard cannot reopen", async () => {
  const { win, orch, dashboards, notifications, watchers, signIns } = await desktop();
  const dashboardUrl = "http://127.0.0.1:3001";
  orch.emit("ready", { cfg: {}, dashboardUrl, needsOwner: true });
  await setImmediate();
  assert.equal(signIns.length, 0);
  assert.equal(watchers[0].dashboardUrl, dashboardUrl);
  watchers[0].notify("Waiting", "Restart the shop");
  notifications[0].emit("click");
  assert.equal(win.visible, true);
  assert.deepEqual(dashboards, [dashboardUrl, dashboardUrl + "/agent/activity"]);
  win.focused = true;
  watchers[0].notify("Waiting", "Restart the blog");
  assert.equal(notifications.length, 1);
  orch.emit("state", { phase: "stopped" });
  assert.equal(watchers[0].stopped, true);
  notifications[0].emit("click");
  assert.equal(dashboards.length, 2);
  orch.emit("ready", { cfg: {}, dashboardUrl });
  await setImmediate();
  assert.equal(signIns.length, 1);
  win.emit("closed");
  assert.equal(watchers[1].stopped, true);
});

test("both permission handlers allow audio only in the Agent main frame", async () => {
  const { orch, contents } = await desktop();
  const dashboardUrl = "http://127.0.0.1:3001";
  orch.state.dashboardUrl = dashboardUrl;
  orch.emit("ready", { cfg: {}, dashboardUrl });
  await setImmediate();
  for (const [path, isMainFrame, mediaType, expected] of [
    ["/agent", true, "audio", true], ["/agent/settings", true, "audio", true],
    ["/agent", false, "audio", false], ["/agent", true, "video", false],
    ["/", true, "audio", false], ["/agents", true, "audio", false],
  ]) {
    const requestingUrl = dashboardUrl + path;
    contents.mainFrame = { url: requestingUrl };
    const details = { requestingUrl, isMainFrame, mediaType, mediaTypes: [mediaType] };
    assert.equal(contents.session.check(contents, "media", dashboardUrl, details), expected);
    let answer;
    contents.session.request(contents, "media", (allowed) => { answer = allowed; }, details);
    assert.equal(answer, expected);
  }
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
  assert.equal(await leave(() => true), false);
  win.loadFile = load;
  assert.equal(await leave(() => true), true);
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
