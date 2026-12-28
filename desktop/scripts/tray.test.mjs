import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";

// Exercise the real menu handlers without launching Electron or touching the OS clipboard.
const { outputText } = ts.transpileModule(readFileSync(new URL("../src/main/tray.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});

function tray() {
  let items;
  const copied = [], notices = [], errors = [];
  const electron = {
    clipboard: { writeText: (text) => copied.push(text) },
    dialog: {
      showMessageBox: async (options) => { notices.push(options); return { response: 0 }; },
      showErrorBox: (_title, message) => errors.push(message),
    },
    Tray: class { on() {} isDestroyed() { return false; } setToolTip() {} setContextMenu(menu) { items = menu; } },
    Menu: { buildFromTemplate: (menu) => menu },
    nativeImage: { createFromPath: () => ({}) },
  };
  const exports = {};
  runInNewContext(outputText, { exports, __dirname: ".", require: (id) => id === "electron" ? electron : path });
  const account = { adminEmail: "local@example.test", adminPassword: "local-password-fixture" };
  const deps = { getPhase: () => "ready", getOpenAtLogin: () => false, getSignIn: () => account, getUpdateChannel: () => undefined };
  exports.createTray(deps);
  const menu = items.find((item) => item.submenu);
  const signIn = items.find((item) => item.label === "Show sign-in details…");
  return { electron, copied, notices, errors, label: menu.label, clients: menu.submenu, signIn, account, deps };
}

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
