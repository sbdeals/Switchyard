import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";

// Exercise the real menu handlers without launching Electron or touching the OS clipboard.
const compile = (name) => ts.transpileModule(fs.readFileSync(new URL(`../src/main/${name}.ts`, import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const linked = compile("linked-computers");
const outputText = compile("tray");

function tray({ platform = "linux", home = ".", env = {}, phase = "ready" } = {}) {
  let items;
  const copied = [], notices = [], errors = [], opened = [], logs = [];
  const electron = {
    shell: { openPath: async (file) => { opened.push(file); return ""; } },
    clipboard: { writeText: (text) => copied.push(text) },
    dialog: {
      showMessageBox: async (options) => { notices.push(options); return { response: 0 }; },
      showErrorBox: (_title, message) => errors.push(message),
    },
    Tray: class { on() {} isDestroyed() { return false; } setToolTip() {} setContextMenu(menu) { items = menu; } },
    Menu: { buildFromTemplate: (menu) => menu },
    nativeImage: { createFromPath: () => ({}) },
  };
  const exports = {}, companion = {};
  const modules = {
    electron, "node:path": path, "node:fs": fs, "node:crypto": { createHash }, "node:os": { homedir: () => home },
    "./linked-computers.js": companion, "./logging.js": { log: (value) => logs.push(value) },
  };
  const context = { __dirname: ".", process: { platform, env }, require: (id) => modules[id] };
  runInNewContext(linked, { ...context, exports: companion });
  runInNewContext(outputText, { ...context, exports });
  const account = { adminEmail: "local@example.test", adminPassword: "local-password-fixture" };
  const deps = { getPhase: () => phase, getOpenAtLogin: () => false, getSignIn: () => account, getUpdateChannel: () => undefined };
  exports.createTray(deps);
  const menu = items.find((item) => item.submenu);
  const signIn = items.find((item) => item.label === "Show sign-in details…");
  return { electron, copied, notices, errors, label: menu.label, clients: menu.submenu, signIn, account, deps, opened, logs,
    items: () => items, refresh: () => exports.refreshTray(deps) };
}

function companionFixture(t, platform) {
  const parent = fs.realpathSync(tmpdir());
  const home = fs.mkdtempSync(path.join(parent, "switchyard-tray-"));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(home)), parent);
    assert.ok(path.basename(home).startsWith("switchyard-tray-"));
    fs.rmSync(home, { recursive: true, force: true });
  });
  const env = { APPDATA: path.join(home, "Roaming"), LOCALAPPDATA: path.join(home, "Local") };
  const windows = platform === "win32";
  const root = path.join(windows ? env.LOCALAPPDATA : path.join(home, "Library", "Application Support"), "Switchyard", "Cluster");
  const manifest = path.join(root, "companion-install.json");
  const launcher = windows
    ? path.join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Switchyard - Linked computers.lnk")
    : path.join(home, "Applications", "Switchyard - Linked computers.app");
  const files = windows
    ? [launcher, path.join(root, "runtime", "launch.js")]
    : [path.join(launcher, "Contents", "Info.plist"), path.join(launcher, "Contents", "MacOS", "launch")];
  files.push(path.join(root, "runtime", "scripts", "cluster", "agent.mjs"));
  const record = { owner: "com.switchyard.linked-computers", files: {}, path: "untrusted.exe" };
  for (const file of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "fixture");
    record.files[file] = createHash("sha256").update("fixture").digest("hex");
  }
  const save = () => fs.writeFileSync(manifest, JSON.stringify(record));
  return { home, platform, env, launcher, files, record, save, manifest };
}

for (const platform of ["win32", "darwin"]) {
  test(`the ${platform} tray offers only a managed Linked computers launcher and rechecks on click`, async (t) => {
    const fixture = companionFixture(t, platform);
    const { items, refresh, opened } = tray({ ...fixture, phase: "stopped" });
    const linkedItem = () => items().find((item) => item.label === "Linked computers");
    assert.equal(linkedItem(), undefined);
    fixture.save();
    refresh();
    assert.equal(items()[1], linkedItem());
    linkedItem().click({ path: "untrusted.exe" });
    await setImmediate();
    assert.deepEqual(opened, [fixture.launcher]);
    fs.writeFileSync(fixture.files[0], "replaced");
    linkedItem().click();
    await setImmediate();
    assert.deepEqual(opened, [fixture.launcher]);
    assert.equal(linkedItem(), undefined);
  });
}

test("missing, malformed and mismatched installs leave normal controls available", (t) => {
  const fixture = companionFixture(t, "win32");
  fixture.record.owner = "other";
  fixture.save();
  const { items, refresh } = tray(fixture);
  assert.equal(items()[1].label, "Open Dokploy in browser");
  fs.writeFileSync(fixture.manifest, "{");
  refresh();
  assert.equal(items()[1].label, "Open Dokploy in browser");
  fixture.record.owner = "com.switchyard.linked-computers";
  fixture.save();
  fs.unlinkSync(fixture.files.at(-1));
  refresh();
  assert.equal(items()[1].label, "Open Dokploy in browser");
});

test("native launch errors stay out of dialogs and logs", async (t) => {
  const fixture = companionFixture(t, "win32");
  fixture.save();
  const { items, logs, electron, errors } = tray(fixture);
  for (const fail of [async () => "private path", async () => { throw Error("private path"); }]) {
    electron.shell.openPath = fail;
    items()[1].click();
    await setImmediate();
  }
  assert.equal(logs.length, 2);
  assert.doesNotMatch(logs.join(" "), /private/);
  assert.deepEqual(errors, []);
});

test("the native sign-in dialog requires an explicit copy and rejects stale accounts", async () => {
  const { signIn, account, electron, copied, deps } = tray();
  electron.dialog.showMessageBox = async (options) => {
    assert.match(options.message, /local@example.test/);
    assert.ok(!JSON.stringify(options).includes(account.adminPassword));
    assert.equal(options.buttons[options.defaultId], "Close");
    assert.equal(options.cancelId, options.defaultId);
    return { response: options.defaultId };
  };
  signIn.click();
  await setImmediate();
  assert.deepEqual(copied, []);
  electron.dialog.showMessageBox = async () => ({ response: 0 });
  signIn.click();
  await setImmediate();
  assert.deepEqual(copied, [account.adminPassword]);
  signIn.click();
  deps.getSignIn = () => undefined;
  await setImmediate();
  assert.deepEqual(copied, [account.adminPassword]);
});

test("the tray warns about owner access, directs users to scoped grants and defaults to Cancel", async () => {
  const { label, clients, electron, copied, notices } = tray();
  assert.match(label, /full owner access/);
  electron.dialog.showMessageBox = async (options) => {
    notices.push(options);
    return { response: options.defaultId };
  };
  for (const client of clients) {
    client.click();
    await setImmediate();
  }
  assert.equal(notices.length, 3);
  for (const dialog of notices) {
    assert.equal(dialog.type, "warning");
    assert.match(dialog.message, /full owner access/);
    assert.match(dialog.detail, /read secrets.*remove services/);
    assert.match(dialog.detail, /Connect AI agent → Scoped access/);
    assert.equal(dialog.buttons[dialog.defaultId], "Cancel");
  }
  assert.deepEqual(copied, []);
});

test("single confirmation copies only the selected fixed command and cancel leaves the clipboard alone", async () => {
  const { electron, copied, notices, clients } = tray();
  clients[0].click();
  clients[1].click();
  await setImmediate();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].cancelId, 1);
  assert.deepEqual(copied, ["switchyard mcp --client codex"]);
  electron.dialog.showMessageBox = async () => ({ response: 1 });
  clients[1].click();
  await setImmediate();
  assert.equal(copied.length, 1);
});

test("dialog and clipboard failures have a safe fallback and release the menu for retry", async () => {
  const { electron, copied, clients, errors } = tray();
  const { showMessageBox } = electron.dialog;
  electron.dialog.showMessageBox = async () => { throw new Error("private native error"); };
  clients[1].click();
  await setImmediate();
  electron.dialog.showMessageBox = showMessageBox;
  const { writeText } = electron.clipboard;
  electron.clipboard.writeText = () => { throw new Error("private clipboard data"); };
  clients[2].click();
  await setImmediate();
  assert.equal(errors.length, 2);
  assert.match(errors[0], /switchyard mcp --client claude/);
  assert.match(errors[1], /switchyard mcp --client cursor/);
  for (const message of errors) assert.match(message, /full owner access/);
  assert.doesNotMatch(errors.join(" "), /private/);
  electron.clipboard.writeText = writeText;
  clients[2].click();
  await setImmediate();
  assert.deepEqual(copied, ["switchyard mcp --client cursor"]);
});
