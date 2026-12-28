import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { BaseUpdater } from "electron-updater/out/BaseUpdater.js";
import { GitHubProvider } from "electron-updater/out/providers/GitHubProvider.js";
import ts from "typescript";

const { outputText } = ts.transpileModule(readFileSync(new URL("../src/main/updater.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});

function updater(checkForUpdates, { platform = "win32", response = 0, leave = true, packaged = true, channel, client } = {}) {
  const app = Object.assign(new EventEmitter(), { isPackaged: packaged, getVersion: () => client?.currentVersion.version ?? "1.1.0" });
  const native = new EventEmitter();
  const state = { checks: 0, downloads: 0, prompts: [], leaves: 0, installs: 0, logs: [] };
  let download;
  const autoUpdater = client ?? Object.assign(new EventEmitter(), {
    async checkForUpdates() {
      state.checks++;
      const result = await checkForUpdates();
      download = result?.download;
      return result;
    },
    downloadUpdate(token) { state.downloads++; return download(token); },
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
  exports.initUpdater(async () => { state.leaves++; return leave; }, channel);
  return { state, app, native, autoUpdater, check: exports.checkForUpdatesInteractive, select: exports.setUpdateChannel };
}

const current = (version) => ({ isUpdateAvailable: false, updateInfo: { version } });
const available = (download = async () => [], version = "1.2.0") =>
  ({ isUpdateAvailable: true, updateInfo: { version }, download });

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
  for (const result of [() => null, () => Promise.reject(failure), () => available(() => Promise.reject(failure)), () => available(null)]) {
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
    return available(() => Promise.reject(new Error("offline")));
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

// Use the installed GitHub feed parser, channel setter, eligibility checks and
// NSIS quit handler. Replace transport and installation to keep the test offline.
function github({ installed, channel, tags, latest }) {
  const requests = [], downloads = [], installs = [];
  let quit;
  const client = new BaseUpdater(null, {
    version: installed, isPackaged: true, whenReady: async () => {}, onQuit(fn) { quit = fn; },
  });
  const executor = {
    async request({ path }) {
      const file = path.split("/releases").at(-1);
      requests.push(file);
      if (file === ".atom") return "<feed>" + tags.map((tag) =>
        `<entry><link href="https://github.com/sbdeals/Switchyard/releases/tag/v${tag}"/><title>v${tag}</title><content>Notes</content></entry>`,
      ).join("") + "</feed>";
      if (file === "/latest") return JSON.stringify({ tag_name: "v" + latest });
      const version = file.split("/")[2].slice(1);
      if (!file.endsWith(version.includes("-") ? "/beta.yml" : "/latest.yml")) throw Error("404");
      return `version: ${version}\nfiles:\n  - url: Switchyard-Setup-${version}.exe\n    sha512: fixture\n`;
    },
  };
  const provider = new GitHubProvider(
    { provider: "github", owner: "sbdeals", repo: "Switchyard", channel: installed.includes("-") ? "beta" : "latest" },
    client, { platform: "win32", executor },
  );
  client.clientPromise = Promise.resolve(provider);
  client.getOrCreateStagingUserId = async () => "fixture";
  client.doDownloadUpdate = async ({ updateInfoAndProvider: { info } }) => {
    downloads.push(provider.resolveFiles(info)[0].url.pathname);
    client.dispatchUpdateDownloaded(info);
    client.addQuitHandler();
    return [];
  };
  client.install = () => installs.push(downloads.at(-1));
  return { ...updater(null, { channel, client, response: 1 }), requests, downloads, installs, quit: () => quit?.(0) };
}

test("packaged Beta defaults to Stable and never downgrades to the older stable release", async () => {
  for (const latest of ["1.2.0", "1.2.1"]) {
    const app = github({ installed: "1.2.1-beta.1", tags: ["1.2.1-beta.2", latest], latest });
    await app.check();
    assert.equal(app.autoUpdater.allowPrerelease, false);
    assert.equal(app.autoUpdater.allowDowngrade, false);
    assert.deepEqual(app.requests, [".atom", "/latest", `/download/v${latest}/latest.yml`]);
    assert.equal(app.downloads.length, latest === "1.2.1" ? 1 : 0);
  }
});

test("Beta skips alpha and RC, then returning to Stable disarms a deferred beta on quit", async () => {
  const tags = ["1.3.0-alpha.1", "1.2.1-rc.1", "1.2.1-beta.1", "1.2.0"];
  const app = github({ installed: "1.2.0", channel: "beta", tags, latest: "1.2.0" });
  await app.check();
  assert.deepEqual(app.requests, [".atom", "/download/v1.2.1-beta.1/beta.yml"]);
  assert.deepEqual(app.downloads, ["/sbdeals/Switchyard/releases/download/v1.2.1-beta.1/Switchyard-Setup-1.2.1-beta.1.exe"]);
  assert.equal(app.autoUpdater.autoInstallOnAppQuit, true);
  await app.select("stable");
  app.quit();
  assert.deepEqual(app.installs, []);
  assert.equal(app.requests.at(-1), "/download/v1.2.0/latest.yml");
  await app.select("beta");
  app.quit();
  assert.deepEqual(app.installs, app.downloads.slice(-1));
});

test("Beta follows a newer stable release using the GitHub latest.yml fallback", async () => {
  const app = github({ installed: "1.2.1-beta.1", channel: "beta", tags: ["1.2.1", "1.2.1-beta.1"], latest: "1.2.1" });
  await app.check();
  assert.deepEqual(app.requests, [".atom", "/download/v1.2.1/beta.yml", "/download/v1.2.1/latest.yml"]);
  assert.equal(app.downloads.length, 1);
});

test("a withdrawn or superseded Beta cannot install on quit after a recheck", async () => {
  for (const replacement of [undefined, "1.2.1-beta.2"]) {
    const tags = ["1.2.1-beta.1", "1.2.0"];
    const app = github({ installed: "1.2.0", channel: "beta", tags, latest: "1.2.0" });
    await app.check();
    assert.equal(app.autoUpdater.autoInstallOnAppQuit, true);
    tags.shift();
    if (replacement) {
      tags.unshift(replacement);
      app.autoUpdater.doDownloadUpdate = async () => { throw Error("new download failed"); };
    }
    await app.check();
    app.quit();
    assert.deepEqual(app.installs, []);
    assert.equal(app.autoUpdater.autoInstallOnAppQuit, false);
  }
});

test("the GitHub provider selects the first compatible feed entry, even if an earlier beta has a higher version", async () => {
  const app = github({ installed: "1.2.0", channel: "beta", tags: ["1.2.0", "1.2.1-beta.1"], latest: "1.2.0" });
  await app.check();
  assert.equal(app.requests.at(-1), "/download/v1.2.0/latest.yml");
  assert.deepEqual(app.downloads, []);
});

test("reject unexpected release metadata before starting a download", async () => {
  for (const [channel, version, tag] of [
    ["stable", "1.2.1-beta.1"], ["beta", "1.2.1-alpha.1"], ["beta", "1.2.1-rc.1"],
    ["beta", "1.2.1-beta"], ["beta", "1.2.1-beta.01"], ["beta", "1.2.1", "v1.2.1-rc.1"],
  ]) {
    const result = available(undefined, version);
    if (tag) result.updateInfo.tag = tag;
    const app = updater(() => result, { channel });
    await app.check();
    assert.equal(app.autoUpdater.autoDownload, false);
    assert.equal(app.state.downloads, 0);
    assert.equal(app.state.installs, 0);
  }
});

test("a channel change supersedes ongoing checks, downloads and restart confirmations", async () => {
  for (const step of ["check", "download", "leave"]) {
    let resume;
    const pause = new Promise((resolve) => { resume = resolve; });
    let cancelled = false, first = true;
    const app = updater(async () => {
      if (!first) return current("1.1.0");
      first = false;
      if (step === "check") await pause;
      const result = available(async () => { if (step === "download") await pause; }, "1.2.1-beta.1");
      result.cancellationToken = { cancel() { cancelled = true; } };
      return result;
    }, { channel: "beta", leave: pause });
    await setImmediate();
    const changing = app.select("stable");
    assert.equal(cancelled, step === "download");
    resume(true);
    await changing;
    assert.equal(app.state.checks, 2);
    assert.equal(app.state.downloads, step === "check" ? 0 : 1);
    assert.equal(app.state.leaves, step === "leave" ? 1 : 0);
    assert.equal(app.state.installs, 0);
    assert.equal(app.autoUpdater.autoInstallOnAppQuit, false);
  }
});
