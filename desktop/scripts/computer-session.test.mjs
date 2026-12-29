import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const scripts = ["computer-overlay", "computer-session"].map((name) => {
  const source = readFileSync(new URL("../src/main/" + name + ".ts", import.meta.url), "utf8");
  return [name, ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText];
});
const origin = "http://127.0.0.1:3001";
const revision = "4a37b810-c861-40d7-b713-816a4712a950";
const id = revision + ".36ee69d1-7602-445b-acd1-16e95cfbbc56";

test("the bundled panel signals paint after rendering the name as text and wires the Stop button", () => {
  const html = readFileSync(new URL("../src/renderer/computer-overlay.html", import.meta.url), "utf8");
  assert.match(html, /is using your computer\./);
  assert.match(html, /<kbd>Esc<\/kbd> to cancel/);
  assert.doesNotMatch(html, /<script/i);
  const messages = [];
  const frames = [];
  const ipc = Object.assign(new EventEmitter(), { send: (name) => messages.push(name) });
  const elements = { "#name": {}, ".line": {}, ".hint": {}, button: {
    addEventListener(event, handler) { this[event] = handler; },
  } };
  const document = { querySelector: (name) => elements[name], getElementById: (id) => elements["#" + id] };
  runInNewContext(readFileSync(new URL("../src/renderer/computer-overlay.cjs", import.meta.url), "utf8"), {
    require: () => ({ ipcRenderer: ipc }), document, requestAnimationFrame: (cb) => frames.push(cb),
    window: { addEventListener: (event, cb) => { assert.equal(event, "DOMContentLoaded"); cb(); } },
  });
  ipc.emit("controller:show", {}, "<Phil>");
  assert.equal(elements["#name"].textContent, "<Phil>");
  frames.shift()();
  assert.deepEqual(messages, []);
  frames.shift()();
  elements.button.click();
  assert.deepEqual(messages, ["controller:painted", "controller:stop"]);
  ipc.emit("controller:stopping");
  assert.equal(elements.button.disabled, true);
  assert.match(elements[".line"].textContent, /Stopping/);
});

function fixture() {
  const f = {
    session: { id, state: "pending", name: "Phil" }, receipt: revision, active: true,
    posts: [], requests: [], windows: [], holds: [], unregistered: [], power: new EventEmitter(),
  };
  const electron = {
    powerMonitor: f.power,
    screen: {
      getCursorScreenPoint: () => ({}),
      getDisplayNearestPoint: () => ({ workArea: { x: -1280, y: 0, width: 1280, height: 720 } }),
    },
    globalShortcut: {
      register(key, handler) {
        assert.equal(key, "Escape");
        if (f.conflict) return false;
        f.escape = handler;
        return true;
      },
      isRegistered: () => Boolean(f.escape),
      unregister(key) { f.unregistered.push(key); f.escape = undefined; },
    },
    BrowserWindow: class extends EventEmitter {
      constructor(options) {
        super();
        this.options = options;
        const ipc = new EventEmitter();
        const mainFrame = {};
        this.webContents = Object.assign(new EventEmitter(), {
          ipc, mainFrame, isDestroyed: () => !!this.dead, setWindowOpenHandler() {},
          send: (type, ...args) => {
            if (type === "controller:show") {
              this.fields = args;
              if (!f.noPaint) ipc.emit("controller:painted", { senderFrame: mainFrame });
            } else if (type === "controller:stopping") this.stopping = true;
          },
        });
        f.windows.push(this);
      }
      setAlwaysOnTop(top) { this.top = top; }
      isAlwaysOnTop() { return this.top; }
      async loadFile() { if (f.failure) throw Error("load failed"); }
      isMinimized() { return false; }
      isVisible() { return this.visible; }
      showInactive() { this.visible = !f.invisible; }
      isDestroyed() { return !!this.dead; }
      destroy() { this.dead = true; this.emit("closed"); }
    },
  };
  const fetch = async (url, options) => {
    f.requests.push({ url, options });
    if (f.offline) throw Error("offline");
    if (options.method === "POST") {
      const body = JSON.parse(options.body);
      f.posts.push(body);
      if (body.action === "ready") {
        f.session = { ...f.session, state: "active" };
        if (f.pendingReady) return f.pendingReady;
      } else {
        if (f.pendingCancel) return f.pendingCancel;
        f.session = null;
      }
    }
    return Response.json({ session: f.session });
  };
  const modules = {
    "node:crypto": { createHmac }, "node:path": path, electron,
    "./autologin.js": { SESSION_COOKIE: "fixture_session" },
  };
  for (const [name, source] of scripts) {
    const exports = {};
    runInNewContext(source, {
      exports, require: (key) => modules[key], __dirname: ".", fetch, AbortController, AbortSignal,
      setInterval: (check, ms) => { f.tick = check; f.ms = ms; },
      clearInterval: () => { f.tick = undefined; },
      setTimeout: (callback) => { f.timeout = callback; }, clearTimeout() {},
    });
    modules["./" + name + ".js"] = exports;
  }
  const ses = { cookies: { get: async () => f.signedOut ? [] : [{ value: "fixture" }] } };
  f.start = () => modules["./computer-session.js"].watchComputerSession(
    ses, origin, "test-secret", async () => f.receipt, () => f.active, (hold) => f.holds.push(hold),
  );
  return f;
}

test("one visible non-activating panel and signed heartbeats span the task, then release Escape", async () => {
  const f = fixture();
  const watch = f.start();
  assert.equal(f.ms, 2000);
  await f.tick();
  assert.equal(f.requests.length, 0);
  watch.changed(revision);
  await setImmediate();
  assert.equal(f.windows.length, 1);
  const panel = f.windows[0];
  assert.equal(panel.options.focusable, false);
  assert.equal(panel.options.alwaysOnTop, true);
  assert.equal(panel.options.webPreferences.sandbox, true);
  assert.equal(panel.options.webPreferences.nodeIntegration, false);
  assert.equal(panel.visible, true);
  assert.deepEqual(Array.from(panel.fields), ["Phil"]);
  assert.ok(f.escape);
  await f.tick();
  assert.equal(f.windows.length, 1);
  assert.deepEqual(f.posts.map((p) => p.action), ["ready", "ready"]);
  assert.ok(f.posts[1].at > f.posts[0].at);
  for (const { url, options } of f.requests) {
    assert.equal(url, origin + "/api/agent/computer-use/session");
    assert.equal(options.headers.cookie, "fixture_session=fixture");
    assert.equal(options.headers.origin, origin);
    assert.equal(options.redirect, "error");
    if (options.method === "POST") {
      const body = JSON.parse(options.body);
      assert.equal(body.id, id);
      const proof = createHmac("sha256", "test-secret").update("noca-session-v1:" + id + ":ready:" + body.at);
      assert.equal(options.headers["x-switchyard-desktop"], proof.digest("hex"));
    }
  }
  f.session = null;
  await f.tick();
  assert.equal(f.escape, undefined);
  assert.equal(panel.dead, true);
  assert.deepEqual(f.unregistered, ["Escape"]);
  assert.equal(f.power.listenerCount("lock-screen"), 0);
  assert.deepEqual(f.holds, []);
  watch.stop();
});

test("a failed panel, missing paint, hidden window or occupied key cannot acknowledge control", async () => {
  for (const reason of ["failure", "noPaint", "invisible", "conflict"]) {
    const f = fixture();
    f[reason] = true;
    const watch = f.start();
    watch.changed(revision);
    await setImmediate();
    if (reason === "noPaint") { f.timeout(); await setImmediate(); }
    assert.deepEqual(f.posts.map((p) => p.action), ["cancel"], reason);
    assert.deepEqual(f.holds, [true, false]);
    assert.equal(f.escape, undefined);
    if (reason === "conflict") assert.deepEqual(f.unregistered, []);
    watch.stop();
  }
});

test("Escape interrupts a ready POST, stops the controller immediately and waits for confirmation", async () => {
  const f = fixture();
  let done;
  f.pendingReady = new Promise((resolve) => { done = resolve; });
  const watch = f.start();
  watch.changed(revision);
  await setImmediate();
  const ready = f.requests.at(-1);
  f.offline = true;
  f.escape();
  assert.equal(ready.options.signal.aborted, true);
  assert.deepEqual(f.holds, [true]);
  assert.equal(f.escape, undefined);
  assert.equal(f.windows[0].stopping, true);
  await setImmediate();
  done(Response.json({ session: f.session }));
  await setImmediate();
  await f.tick();
  assert.deepEqual(f.holds, [true]);
  assert.equal(f.windows[0].dead, undefined);
  f.offline = false;
  await f.tick();
  assert.deepEqual(f.posts.map((p) => p.action), ["ready", "cancel"]);
  assert.deepEqual(f.holds, [true, false]);
  assert.equal(f.windows[0].dead, true);
  watch.stop();
});

test("only a Stop click from the overlay's own main frame cancels the active task", async () => {
  const f = fixture();
  const watch = f.start();
  watch.changed(revision);
  await setImmediate();
  const web = f.windows[0].webContents;
  web.ipc.emit("controller:stop", { senderFrame: {} });
  assert.equal(f.holds.length, 0);
  web.ipc.emit("controller:stop", { senderFrame: web.mainFrame });
  assert.deepEqual(f.holds, [true]);
  await setImmediate();
  assert.deepEqual(f.posts.map((p) => p.action), ["ready", "cancel"]);
  watch.stop();
});

test("no acknowledgement for a stale receipt, another pairing, no owner or an orphaned session", async () => {
  for (const reason of ["stale", "other", "signedOut", "orphan"]) {
    const f = fixture();
    if (reason === "stale") f.receipt = undefined;
    if (reason === "other") f.session.id = id.split(".").reverse().join(".");
    if (reason === "signedOut") f.signedOut = true;
    if (reason === "orphan") f.session.state = "active";
    const watch = f.start();
    watch.changed(revision);
    await setImmediate();
    assert.ok(!f.posts.some((p) => p.action === "ready"), reason);
    assert.equal(f.escape, undefined);
    watch.stop();
  }
});

test("losing visibility, the process, sign-in, pairing, or the app releases the hotkey and stops control", async () => {
  for (const reason of ["hide", "crash", "lock", "signout", "disconnect", "quit"]) {
    const f = fixture();
    const watch = f.start();
    watch.changed(revision);
    await setImmediate();
    if (reason === "hide") f.windows[0].emit("hide");
    if (reason === "crash") f.windows[0].webContents.emit("render-process-gone");
    if (reason === "lock") f.power.emit("lock-screen");
    if (reason === "signout") { f.signedOut = true; await f.tick(); }
    if (reason === "disconnect") watch.changed();
    if (reason === "quit") watch.stop();
    assert.equal(f.escape, undefined, reason);
    assert.equal(f.holds[0], true, reason);
    await setImmediate();
    watch.stop();
    assert.equal(f.tick, undefined);
  }
});
