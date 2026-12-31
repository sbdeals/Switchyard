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
const scripts = ["logging", "settings", "linked-computers", "tray", "url-policy", "orchestrator", "local-client", "index"].map((name) => {
  const source = readFileSync(new URL(`../src/main/${name}.ts`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  return [name, outputText];
});

const ordinary = path.resolve("default", "config.json");
const separate = path.resolve("client", "config.json");
const profile = { dokployPort: 4111, dashboardPort: 4222, adminEmail: "client@example.invalid", adminPassword: "fixture", sessionSecret: "fixture" };

async function desktop({ preferences, platform = "win32", writable = true, argv = [], local = {} } = {}) {
  const events = [];
  const app = Object.assign(new EventEmitter(), {
    getVersion: () => "1.2.1-beta.19",
    isPackaged: true, requestSingleInstanceLock: () => { events.push("lock"); return true; }, whenReady: async () => {},
    setPath: (name, dir) => events.push([name, dir]), quit: () => events.push("quit"),
    getPath: () => ".", getLoginItemSettings: () => ({}), setLoginItemSettings() { events.push("login-item"); }, setAppUserModelId() {},
  });
  const autoUpdater = new EventEmitter();
  const ipc = {}, sent = [], file = [], dashboards = [];
  const updates = { preferences, channels: [], errors: [] };
  const state = { app, autoUpdater, ipc, sent, file, dashboards, watchers: [], controllers: [], notifications: [], signIns: [], updates, events };
  const contents = Object.assign(new EventEmitter(), {
    isDestroyed: () => !!contents.destroyed,
    getURL: () => contents.mainFrame.url,
    session: {
      async fetch(url, options) {
        events.push([url, options.credentials, options.redirect]);
        return Response.json({}, { status: local.rejected ? 401 : 200 });
      },
      setPermissionCheckHandler(handler) { this.check = handler; },
      setPermissionRequestHandler(handler) { this.request = handler; },
    },
    setWindowOpenHandler() {}, send: (...args) => sent.push(args),
  });
  const electron = {
    app, autoUpdater, session: {
      fromPartition: (name) => {
        assert.equal(name, "local-client");
        return contents.session;
      },
    }, dialog: {
      showMessageBoxSync: (_, options) => { updates.prompt = options; return updates.response ?? 0; },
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
      constructor(options) { super(); state.win = this; state.opened = options.show; state.options = options; }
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
    electron, "node:path": path, "node:url": url, "node:events": { EventEmitter }, "node:os": { homedir: () => "." },
    "node:fs": {
      mkdirSync() {}, appendFileSync: (_, line) => file.push(line),
      realpathSync: (name) => name === separate && local.alias ? ordinary : name,
      statSync: () => ({ nlink: local.links ?? 1, isFile: () => true }),
      existsSync: (name) => name === ordinary || updates.preferences != null,
      readFileSync: (name) => {
        if (name === separate) return JSON.stringify({ ...profile, ...local.fields });
        events.push("ordinary-read");
        return updates.preferences;
      },
      writeFileSync: (name, value) => {
        if (!writable || path.basename(name) !== "desktop.json") throw Error("read only");
        updates.preferences = value;
      },
    },
    "../../../cli/src/core/config.js": {
      configPath: () => "config.json", configPathFor: () => ordinary, defaultConfig: () => ({}),
      validateConfigPorts(cfg) { if (cfg.dashboardPort > 65535) throw Error("bad port"); },
      assertLocalDokployEndpoint(cfg) { if (cfg.dokployUrl) throw Error("external"); },
    },
    "../../../cli/src/version.js": { CLI_VERSION: "1.2.1-beta.18" },
    "../../../cli/src/core/switchyard-container.js": {
      waitSwitchyardHealthy: (port) => {
        events.push(["health", port]);
        return { shallow: true, deep: !local.offline, version: "1.2.1" };
      },
    },
    "./prereqs.js": { augmentPath() {} },
    "./autologin.js": { establishDashboardSession: async (ses, cfg) => {
      if (local.file) events.push(["login", ses === contents.session, cfg.adminEmail, cfg.dokployPort]);
      state.signIns.push(true);
      return !local.denied;
    } },
    "./noca.js": { watchComputerController: (_, dashboardUrl, active) => {
      const item = { dashboardUrl, active, stopped: false, checks: 0 };
      state.controllers.push(item);
      return { check: () => item.checks++, stop: () => { item.stopped = true; } };
    } },
    "./approvals.js": { watchApprovals: (_, dashboardUrl, notify, __, change) => {
      const watcher = { dashboardUrl, notify, change, stopped: false };
      state.watchers.push(watcher);
      return () => { watcher.stopped = true; };
    } },
    "./updater.js": {
      initUpdater: (leave, channel) => { state.leave = leave; updates.channels.push(channel); },
      setUpdateChannel: (channel) => updates.channels.push(channel),
      checkForUpdatesInteractive: async () => updates.checked = updates.channels.at(-1),
    },
  };
  for (const [name, script] of scripts) {
    const exports = {};
    runInNewContext(script, {
      exports, __dirname: ".", URL, AbortSignal, process: {
        platform, env: { SWITCHYARD_CONFIG: local.file, SWITCHYARD_RECOVERY: local.recovery }, argv,
      },
      require: (id) => modules[id] ?? {},
    });
    modules[`./${name}.js`] = exports;
    if (name === "orchestrator") exports.Orchestrator.prototype.run = function (opts) { state.orch = this; state.run = opts; };
  }
  await setImmediate();
  return { ...state, contents, ...modules["./logging.js"] };
}

test("--connect-local isolates storage before locking, verifies the profile and exposes only Show and Quit", async () => {
  const client = await desktop({ argv: ["--connect-local", "--agent", "https://external.invalid/"], local: { file: separate } });
  const { events, contents, options, win, tray, dashboards, ipc, updates, run } = client;
  const base = "http://127.0.0.1:4222";
  assert.deepEqual(events, [
    ["userData", separate + ".desktop"], ["sessionData", separate + ".desktop"], "lock",
    ["health", 4222], ["login", true, profile.adminEmail, 4111], [base + "/api/agent/assistant", "include", "error"],
  ]);
  assert.deepEqual(dashboards, [base + "/agent"]);
  assert.equal(options.webPreferences.session, contents.session);
  assert.equal(options.webPreferences.preload, undefined);
  assert.match(options.title, /Local connection.*127\.0\.0\.1:4222/);
  assert.deepEqual(Array.from(tray.menu, (item) => item.label), ["Show", "Quit"]);
  assert.deepEqual(updates.channels, []);
  assert.deepEqual(client.controllers, []);
  assert.equal(run, undefined);
  assert.deepEqual(ipc, {});
  let blocked = 0;
  win.emit("page-title-updated", { preventDefault: () => blocked++ });
  contents.emit("will-navigate", { preventDefault: () => blocked++ }, "http://127.0.0.1:3001/agent");
  assert.equal(blocked, 2);
  contents.emit("did-navigate", {}, base + "/login?next=%2Fagent");
  await setImmediate();
  assert.deepEqual(events.at(-1), ["login", true, profile.adminEmail, 4111]);
  assert.deepEqual(dashboards, [base + "/agent", base + "/agent"]);
  contents.emit("did-navigate", {}, base + "/login");
  assert.equal(events.at(-1), "quit");
});

test("--connect-local never falls back to normal startup, a default profile or a different account", async () => {
  for (const local of [
    {}, { file: "relative.json" }, { file: ordinary }, { file: separate, alias: true }, { file: separate, links: 2 },
    { file: separate, fields: { adminPassword: "" } }, { file: separate, fields: { dashboardPort: undefined } },
    { file: separate, fields: { dashboardPort: 77777 } }, { file: separate, fields: { dashboardPort: 4111 } },
    { file: separate, fields: { dokployUrl: "https://external.invalid" } },
    { file: separate, offline: true }, { file: separate, denied: true }, { file: separate, rejected: true },
  ]) {
    const { events, updates, dashboards, run, win } = await desktop({ argv: ["--connect-local"], local });
    assert.equal(events.at(-1), "quit");
    assert.ok(!events.includes("login-item") && !events.includes("ordinary-read"));
    assert.equal(updates.errors.length, 1);
    assert.doesNotMatch(updates.errors[0], /fixture|client@example/);
    assert.deepEqual(updates.channels, []);
    assert.deepEqual(dashboards, []);
    assert.equal(run, undefined);
    assert.equal(win, undefined);
  }
});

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

async function runningWindow() {
  const desktopWindow = await desktop();
  const dashboardUrl = "http://127.0.0.1:3101";
  desktopWindow.orch.snapshot = () => ({ phase: "ready", dashboardUrl });
  desktopWindow.orch.emit("ready", { cfg: {}, dashboardUrl });
  await setImmediate();
  return { ...desktopWindow, dashboardUrl };
}

test("a main-frame socket loss offers Retry without replaying an action or recording a URL", async () => {
  const { dashboardUrl, contents, ipc, dashboards, file, sent, log } = await runningWindow();
  const fail = (url, main = true, code = -15) => contents.emit("did-fail-load", {}, code, "ERR_SOCKET_NOT_CONNECTED", url, main);
  fail(dashboardUrl + "/agent/brain", false);
  fail(dashboardUrl + "/agent/brain", true, -3);
  assert.equal(contents.getURL(), dashboardUrl);
  for (const [route, destination] of [
    ["/agent/brain?key=private-fixture#secret", "/agent/brain"],
    ["/agent?c=private-fixture", "/agent"],
    ["/api/agent/assistant?key=private-fixture", ""],
    ["/agent/unknown/act", ""],
    ["/", ""],
    ["https://external.invalid/agent/brain", ""],
    ["http://private-fixture@127.0.0.1:3101/agent/brain", ""],
  ]) {
    const before = dashboards.length;
    fail(route.startsWith("/") ? dashboardUrl + route : route);
    await setImmediate();
    assert.equal(dashboards.length, before);
    const source = { senderFrame: contents.mainFrame };
    const status = ipc.getState(source);
    assert.equal(status.phase, "error");
    assert.equal(status.error.actions[0].label, "Retry");
    log("waiting for a click");
    assert.equal(sent.at(-1)[1].phase, "error");
    await ipc.action(source, status.error.actions[0].id, "https://external.invalid/");
    await ipc.action(source, "openDashboard");
    assert.equal(dashboards.length, before + 1);
    assert.equal(dashboards.at(-1), dashboardUrl + destination);
  }
  assert.doesNotMatch(JSON.stringify([file, sent, dashboards]), /private-fixture|secret|external\.invalid/);
});

test("Retry expires on quit, navigation or a change of installation", async () => {
  for (const change of ["quit", "navigate", "stop", "replace"]) {
    const { dashboardUrl, app, contents, orch, dashboards, ipc } = await runningWindow();
    contents.emit("did-fail-load", {}, -15, "ERR_SOCKET_NOT_CONNECTED", dashboardUrl + "/agent/brain", true);
    const source = { senderFrame: contents.mainFrame };
    if (change === "quit") app.emit("before-quit", {});
    if (change === "navigate") contents.mainFrame = { url: dashboardUrl + "/agent/apps" };
    if (change === "stop") orch.emit("state", { phase: "stopped" });
    if (change === "replace") orch.emit("ready", { cfg: {}, dashboardUrl: "http://127.0.0.1:3102" });
    await ipc.action(source, "openDashboard");
    await setImmediate();
    assert.ok(!dashboards.includes(dashboardUrl + "/agent/brain"));
  }
});

test("client-only Retry opens the safe local page without loading a privileged status view", async () => {
  const { contents, dashboards, updates, events } = await desktop({ argv: ["--connect-local", "--agent"], local: { file: separate } });
  const base = "http://127.0.0.1:4222";
  const fail = () => contents.emit("did-fail-load", {}, -15, "ERR_SOCKET_NOT_CONNECTED", base + "/agent/brain?key=private-fixture", true);
  fail();
  assert.equal(updates.prompt.buttons[0], "Retry");
  assert.deepEqual(dashboards, [base + "/agent", base + "/agent/brain"]);
  updates.response = 1;
  fail();
  assert.equal(events.at(-1), "quit");
  assert.equal(dashboards.length, 2);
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

// Exercise the same preload, owner check, native prompt and tray settings as
// the installed app. Only Electron and disk I/O are replaced in this harness.
function settingsBridge({ dashboardUrl, contents, ipc }, platform = "win32") {
  contents.mainFrame = { url: dashboardUrl + "/agent/settings#about" };
  const exposed = {};
  const ipcRenderer = Object.assign(new EventEmitter(), {
    invoke: (id, ...args) => ipc[id]({ sender: contents, senderFrame: contents.mainFrame }, ...args),
  });
  contents.send = (id, ...args) => ipcRenderer.emit(id, {}, ...args);
  const contextBridge = { exposeInMainWorld: (key, object) => exposed[key] = object };
  const { outputText } = ts.transpileModule(readFileSync(new URL("../src/preload.ts", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  runInNewContext(outputText, { exports: {}, process: { platform }, require: () => ({ contextBridge, ipcRenderer }) });
  return exposed;
}

test("About uses the actual Windows updater, honors cancel, and follows tray changes", async () => {
  const state = await runningWindow();
  const { updates, tray, dashboardUrl, events } = state;
  const exposed = settingsBridge(state);
  const bridge = exposed.switchyardUpdates;
  assert.equal(await exposed.switchyardDesktop.getState(), null);
  assert.deepEqual({ ...await bridge.getVersions() }, { desktop: "1.2.1-beta.19", cli: "1.2.1-beta.18" });
  assert.equal(await bridge.getChannel(), "stable");
  assert.deepEqual(events.at(-1), [dashboardUrl + "/api/agent/assistant", "include", "error"]);
  const seen = [];
  const unsubscribe = bridge.onChange((...args) => seen.push(args));
  assert.equal(await bridge.setChannel("beta"), "stable");
  assert.equal(updates.prompt.buttons[updates.prompt.defaultId], "Cancel");
  assert.equal(updates.preferences, undefined);
  updates.response = 0;
  assert.equal(await bridge.setChannel("beta"), "beta");
  assert.equal(await bridge.check(), true);
  assert.equal(updates.checked, "beta");
  await setImmediate();
  const item = tray.menu.find((entry) => entry.label === "Update channel (Beta)");
  assert.equal(item.submenu[1].checked, true);
  assert.equal(JSON.parse(updates.preferences).updateChannel, "beta");
  item.submenu[0].click();
  await setImmediate();
  assert.deepEqual(seen, [["beta"], ["stable"]]);
  unsubscribe();
  assert.equal(await bridge.setChannel("beta"), "beta");
  assert.equal(await bridge.setChannel("stable"), "stable");
  await setImmediate();
  assert.deepEqual(seen, [["beta"], ["stable"]]);
  assert.deepEqual(updates.channels, ["stable", "beta", "stable", "beta", "stable"]);
  assert.equal(settingsBridge(state, "darwin").switchyardUpdates, undefined);
});

test("the update bridge rejects other windows, subframes, pages and sessions without owner access", async () => {
  const state = await runningWindow();
  const { contents, ipc, dashboardUrl, updates, events } = state;
  const bridge = settingsBridge(state).switchyardUpdates;
  const senderFrame = contents.mainFrame;
  const before = events.length;
  assert.equal(await ipc["updates:get"]({ sender: {}, senderFrame }), null);
  assert.equal(await ipc["updates:get"]({ sender: contents, senderFrame: { ...senderFrame } }), null);
  assert.equal(await ipc["updates:get"]({ sender: contents, senderFrame: null }), null);
  assert.equal(await ipc["updates:versions"]({ sender: {}, senderFrame }), null);
  assert.equal(await ipc["updates:versions"]({ sender: contents, senderFrame: { ...senderFrame } }), null);
  for (const invalid of [null, "alpha", "https://invalid.test", { channel: "beta" }]) {
    assert.equal(await bridge.setChannel(invalid), null);
  }
  for (const url of [dashboardUrl + "/login", dashboardUrl + "/agent", dashboardUrl + "/agent/settings-other",
    "http://127.0.0.1:3102/agent/settings", "https://external.invalid/agent/settings", "http://user@127.0.0.1:3101/agent/settings"]) {
    contents.mainFrame = { url };
    assert.equal(await bridge.getVersions(), null);
    assert.equal(await bridge.setChannel("beta"), null);
    assert.equal(await bridge.check(), false);
  }
  assert.equal(events.length, before);
  contents.mainFrame = senderFrame;
  for (const response of [() => Response.json({}, { status: 403 }), () => new Response("<html/>"), () => { throw Error("offline"); }]) {
    contents.session.fetch = response;
    assert.equal(await bridge.getVersions(), null);
    assert.equal(await bridge.getChannel(), null);
    assert.equal(await bridge.setChannel("beta"), null);
    assert.equal(await bridge.check(), false);
  }
  assert.equal(updates.prompt, undefined);
  assert.equal(updates.checked, undefined);
  assert.equal(updates.preferences, undefined);
});

test("About rechecks authorization across navigation and after the Beta prompt", async () => {
  const state = await runningWindow();
  const { contents, updates } = state;
  const bridge = settingsBridge(state).switchyardUpdates;
  updates.response = 0;
  let calls = 0;
  contents.session.fetch = async () => Response.json({}, { status: ++calls === 1 ? 200 : 403 });
  await bridge.setChannel("beta");
  assert.equal(calls, 2);
  assert.equal(updates.preferences, undefined);
  contents.session.fetch = async () => {
    contents.mainFrame = { url: state.dashboardUrl + "/login" };
    return Response.json({});
  };
  assert.equal(await bridge.check(), false);
  assert.equal(updates.checked, undefined);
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

test("only a ready Windows primary dashboard watches its paired local controller", async () => {
  const { app, controllers, orch, watchers } = await desktop();
  const info = { cfg: {}, dashboardUrl: "http://127.0.0.1:3001" };
  orch.emit("ready", { ...info, needsOwner: true });
  await setImmediate();
  assert.equal(controllers.length, 0);
  orch.emit("ready", info);
  await setImmediate();
  assert.equal(controllers[0].dashboardUrl, info.dashboardUrl);
  assert.equal(controllers[0].active(), true);
  watchers.at(-1).change();
  assert.equal(controllers[0].checks, 1);
  orch.emit("state", { phase: "error" });
  assert.equal(controllers[0].stopped, true);
  orch.emit("ready", info);
  await setImmediate();
  app.emit("will-quit");
  assert.equal(controllers[1].stopped, true);
  for (const opts of [{ platform: "darwin" }, { local: { recovery: "1" } }, { argv: ["--recovery"] }]) {
    const disabled = await desktop(opts);
    disabled.orch.emit("ready", info);
    await setImmediate();
    assert.equal(disabled.controllers.length, 0);
  }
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
