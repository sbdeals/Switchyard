/**
 * Electron main entry: one window that swaps between the local status/wizard
 * view (file://) and the dashboard itself (http://127.0.0.1:<port>) once the
 * stack is healthy. A tray icon keeps the app alive when the window is closed;
 * quitting the app never stops the stack (containers restart unless-stopped).
 *
 * Smoke mode (SWITCHYARD_DESKTOP_SMOKE=1): no window — run the orchestrator,
 * print state transitions as JSON lines, exit 0 once the dashboard is healthy
 * and the auto-login cookie verifies end to end. Exit codes: 1 error, 2 user
 * interaction required, 3 timeout.
 */
import { join } from "node:path";

import { app, autoUpdater, BrowserWindow, dialog, ipcMain, Menu, Notification, session, shell, systemPreferences } from "electron";

import { CONTROL_PLANE_RESET_NOTICE } from "../../../cli/src/core/control-plane.js";
import { CLI_VERSION } from "../../../cli/src/version.js";
import { watchApprovals } from "./approvals.js";
import { establishDashboardSession, SESSION_COOKIE } from "./autologin.js";
import { clientSession, connectLocalClient, prepareLocalClient } from "./local-client.js";
import { initLogging, log, logFilePath } from "./logging.js";
import { watchComputerController } from "./noca.js";
import type { ReadyInfo, UiState } from "./orchestrator.js";
import { Orchestrator } from "./orchestrator.js";
import { augmentPath, DOCKER_INSTALL_DOCS_URL, DOCKER_LICENSE_URL } from "./prereqs.js";
import { loadSettings, saveSettings } from "./settings.js";
import { chooseUpdateChannel, createClientTray, createTray, refreshTray, TrayDeps } from "./tray.js";
import { checkForUpdatesInteractive, initUpdater, setUpdateChannel } from "./updater.js";
import { isAgentPage, isTrustedIpcSender, isUpdateSettingsFrame, isUpdateSettingsPage, navigationDecision, pageAfterSignIn, permissionDecision, shouldShowStatusOnLoadFailure } from "./url-policy.js";
import { DESKTOP_VERSION } from "./version.js";

const SMOKE = process.env.SWITCHYARD_DESKTOP_SMOKE === "1";
let openAgent = process.argv.includes("--agent");
const SMOKE_TIMEOUT_MS = 12 * 60_000;
const STATUS_FILE_PATH = join(__dirname, "index.html");

/** Links the status view may open in the system browser. */
const EXTERNAL_URL_ALLOWLIST = [DOCKER_LICENSE_URL, DOCKER_INSTALL_DOCS_URL];

let win: BrowserWindow | null = null;
let currentView: "status" | "dashboard" = "status";
let ready: ReadyInfo | null = null;
let retryPage: string | undefined;
let signedInAt = 0;
let signingIn = Promise.resolve(false);
let quitting = false;
let asking = false;

let client: ReadyInfo | undefined;
let orchestrator: Orchestrator;
let settings: ReturnType<typeof loadSettings>;

// Smoke mode runs windowless (often in headless/sandboxed environments where
// no GPU exists); --gpu-safe / SWITCHYARD_DISABLE_GPU cover machines and
// remote-desktop sessions where Chromium's GPU process fatally fails to start.
const GPU_SAFE =
  SMOKE || process.argv.includes("--gpu-safe") || process.env.SWITCHYARD_DISABLE_GPU === "1";
if (GPU_SAFE) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch("disable-gpu");
  app.commandLine.appendSwitch("disable-gpu-compositing");
  // Without this the viz compositor still runs as a separate "GPU process",
  // which fatally crashes in session-0/service contexts (STATUS_BREAKPOINT).
  app.commandLine.appendSwitch("in-process-gpu");
}

// After repeated GPU-process crashes Chromium gives up and kills the whole app
// ("GPU process isn't usable") — relaunch in software rendering before that.
let gpuCrashes = 0;
app.on("child-process-gone", (_e, details) => {
  if (details.type !== "GPU") return;
  gpuCrashes++;
  if (!GPU_SAFE && gpuCrashes >= 2) {
    app.relaunch({ args: [...process.argv.slice(1).filter((a) => a !== "--gpu-safe"), "--gpu-safe"] });
    app.exit(0);
  }
});

launch();

function launch(): void {
  if (process.argv.includes("--connect-local")) {
    try {
      client = prepareLocalClient();
    } catch {
      return clientFailure("Set SWITCHYARD_CONFIG to the absolute path of a separate local profile with both ports and sign-in details.");
    }
  } else {
    orchestrator = new Orchestrator();
    settings = loadSettings();
  }
  if (!app.requestSingleInstanceLock()) return app.quit();
  // A second launch must not navigate away from work in the existing window.
  app.on("second-instance", () => showWindow());
  void main();
}

function clientFailure(message: string): void {
  if (quitting) return;
  dialog.showErrorBox("Switchyard local connection", message);
  app.quit();
}

async function main(): Promise<void> {
  await app.whenReady();
  app.setAppUserModelId(client ? "dev.switchyard.desktop.local" : "dev.switchyard.desktop");
  initLogging();
  if (!client) augmentPath();

  if (SMOKE && !client) {
    runSmoke();
    return;
  }

  if (app.isPackaged && process.platform !== "darwin") Menu.setApplicationMenu(null);
  app.on("activate", () => showWindow()); // macOS dock click
  app.on("before-quit", (e) => {
    if (asking) e.preventDefault();
    else quitting = true;
  });
  app.on("window-all-closed", () => {
    /* keep running in the tray on every platform */
  });

  if (client) {
    try {
      await connectLocalClient(client, openAgent);
      if (quitting) return;
      ready = client;
      createWindow(true);
      createClientTray(clientTitle(client), showWindow, () => app.quit());
      const stop = watchApprovals(clientSession(), client.dashboardUrl, notify);
      win?.once("closed", stop);
      await loadDashboard(client.dashboardUrl + (openAgent ? "/agent" : ""));
    } catch {
      clientFailure("Could not connect to the local dashboard. Check that both services are running and this profile can sign in.");
    }
    return;
  }

  applyLoginItem();
  const hiddenLaunch = !openAgent &&
    (process.argv.includes("--hidden") || app.getLoginItemSettings().wasOpenedAtLogin);
  createWindow(!hiddenLaunch);
  createTray(trayDeps());
  initUpdater(leavePage, settings.updateChannel);
  wireOrchestrator();
  wireIpc();
  // On a Mac, an update closes the window before "before-quit".
  autoUpdater.on("before-quit-for-update", () => {
    quitting = true;
  });
  void orchestrator.run({ agent: openAgent });
}

// ---- window ------------------------------------------------------------------

const clientTitle = (info: ReadyInfo) => `Switchyard · Local connection · 127.0.0.1:${info.cfg.dashboardPort}`;
const dashboardOrigin = () => client?.dashboardUrl ?? orchestrator.snapshot().dashboardUrl;

// Electron can destroy the contents before "closed". Updater logs can arrive
// even later, after both the renderer and the native window are gone.
function liveWindow(): BrowserWindow | null {
  if (!win || win.isDestroyed()) return null;
  const contents = win.webContents;
  return contents && !contents.isDestroyed() ? win : null;
}

function createWindow(show: boolean): void {
  win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 960,
    minHeight: 600,
    show,
    backgroundColor: "#0b101c",
    icon: join(__dirname, "window.png"),
    title: client ? clientTitle(client) : "Switchyard",
    webPreferences: {
      ...(client ? { session: clientSession() } : { preload: join(__dirname, "preload.cjs") }),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  if (client) win.on("page-title-updated", (event) => event.preventDefault());
  win.once("closed", () => {
    win = null;
  });

  // Closing the window minimizes to the tray; the stack (and the app) live on.
  win.on("close", (e) => {
    if (asking) return e.preventDefault();
    if (!quitting) {
      e.preventDefault();
      liveWindow()?.hide();
    }
  });

  // Only the local status view and the dashboard render inside the app —
  // everything else (deployed app URLs, GitHub, Dokploy) opens in the browser.
  const decideNavigation = (url: string) =>
    navigationDecision(url, STATUS_FILE_PATH, dashboardOrigin());
  const afterSignIn = (url: string) => pageAfterSignIn(url, dashboardOrigin());
  let answering = false;
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (afterSignIn(url)) {
      // The page's notice stays for a while, so people click again. They get one answer at a time.
      if (answering) return { action: "deny" };
      answering = true;
      void signInAgain().then(async (ok) => {
        if (!ok && !(await signingIn)) {
          if (client) return clientFailure("Could not sign in again with the local profile.");
          return loadDashboard(url);
        }
        const target = liveWindow();
        if (target && !quitting) await dialog.showMessageBox(target, { type: "info", title: "Switchyard", message: "You're signed in again.", detail: "Repeat your last step." });
      }).finally(() => { answering = false; });
    } else if (!client && decideNavigation(url) !== "deny") {
      const { protocol } = new URL(url);
      if (protocol === "http:" || protocol === "https:") void shell.openExternal(url);
    }
    return { action: "deny" };
  });
  const guardNavigation = (e: { preventDefault(): void }, url: string) => {
    if (client && !url.startsWith(client.dashboardUrl + "/")) return e.preventDefault();
    const decision = decideNavigation(url);
    if (decision !== "allow") {
      e.preventDefault();
      if (decision === "external") void shell.openExternal(url);
    }
  };
  const onNavigated = (_e: unknown, url: string) => {
    const page = afterSignIn(url);
    if (page) void signInAgain().then(async (ok) => {
      if (ok) void loadDashboard(page);
      else if (client && !(await signingIn)) clientFailure("Could not sign in again with the local profile.");
    });
    else if (client && url.split(/[?#]/)[0] === client.dashboardUrl + "/login") app.quit();
  };
  win.webContents.on("did-navigate", onNavigated);
  win.webContents.on("did-navigate-in-page", onNavigated);
  win.webContents.on("will-navigate", guardNavigation);
  win.webContents.on("will-redirect", guardNavigation);
  win.webContents.session.setPermissionCheckHandler(
    (contents, permission, requestingOrigin, details) => {
      if (contents?.isDestroyed()) return false;
      let requestingUrl = details.requestingUrl || requestingOrigin;
      // A file origin alone cannot identify the bundled document. Only the main
      // frame may fall back to the webContents URL when its full URL is absent.
      if ((!requestingUrl || requestingUrl === "file://") && details.isMainFrame) {
        requestingUrl = contents?.getURL() || "";
      }
      return permissionDecision(
        permission,
        requestingUrl,
        STATUS_FILE_PATH,
        dashboardOrigin(),
        details.isMainFrame && contents && isAgentPage(contents.getURL(), ready?.dashboardUrl) ? [details.mediaType] : undefined,
      );
    },
  );
  win.webContents.session.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (contents.isDestroyed()) return callback(false);
    const requestingUrl = details.requestingUrl || (details.isMainFrame ? contents.getURL() : "");
    const media = "mediaTypes" in details && details.isMainFrame && isAgentPage(contents.getURL(), ready?.dashboardUrl)
      ? details.mediaTypes : undefined;
    const allowed = permissionDecision(permission, requestingUrl, STATUS_FILE_PATH, dashboardOrigin(), media);
    if (allowed && permission === "media" && process.platform === "darwin") {
      void systemPreferences.askForMediaAccess("microphone").then(callback, () => callback(false));
    } else callback(allowed);
  });
  // Browsers ask before they leave a page with unsaved text. Electron stays there without
  // a word, so "Quit" would do nothing.
  win.webContents.on("will-prevent-unload", (e) => {
    const target = liveWindow();
    if (!target) return;
    showWindow();
    asking = true;
    const choice = dialog.showMessageBoxSync(target, {
      type: "question",
      title: "Switchyard",
      message: "Discard unsaved changes?",
      detail: "The page has changes that aren't saved.",
      buttons: ["Keep editing", "Discard"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    asking = false;
    if (choice === 1) {
      e.preventDefault();
      // Clicking the window's X while the question is open stops the quitting.
      if (quitting) target.once("closed", () => app.quit());
    } else quitting = false;
  });
  win.webContents.on("did-fail-load", (_e, code, _desc, url, mainFrame) => {
    if (!mainFrame || quitting || !ready || !shouldShowStatusOnLoadFailure(currentView, code)) return;
    // Retry opens a known page with a new GET. Never replay the failed request
    // or keep a URL that might include an action, credentials or a query.
    const path = URL.parse(url)?.pathname ?? "";
    const page = isAgentPage(url, ready.dashboardUrl) && /^\/agent(?:\/(?:activity|apps|brain|kits|settings))?$/.test(path)
      ? ready.dashboardUrl + path : ready.dashboardUrl;
    log(`Dashboard window failed to load (${code}).`);
    if (client) {
      const target = liveWindow();
      if (!target) return;
      const answer = dialog.showMessageBoxSync(target, {
        type: "warning", message: "Could not reach the local dashboard.", buttons: ["Retry", "Quit"], cancelId: 1,
      });
      if (answer === 0) void loadDashboard(page);
      else app.quit();
      return;
    }
    retryPage = page;
    void loadStatusView();
  });

  if (!client) void loadStatusView();
}

function statusForWindow(state: UiState): UiState {
  if (!retryPage || state.phase !== "ready") return state;
  return { ...state, phase: "error", error: {
    title: "Could not reach the dashboard",
    message: "Retry opens the page again. Check Activity before repeating your last action.",
    actions: [{ id: "openDashboard", label: "Retry", kind: "primary" }],
  } };
}

async function loadStatusView(): Promise<void> {
  const target = liveWindow();
  if (!target || quitting) return;
  currentView = "status";
  await target.loadFile(STATUS_FILE_PATH).catch(() => {});
}

/** Before an update's installer starts, which waits for no answer. False if unsaved text should stay. */
async function leavePage(current: () => boolean): Promise<boolean> {
  const target = liveWindow();
  if (!target || quitting) return false;
  try {
    await target.loadFile(STATUS_FILE_PATH);
  } catch {
    return false;
  }
  if (quitting || liveWindow() !== target) return false;
  currentView = "status";
  if (!current()) {
    // Changing channels during navigation cancelled the pending installer.
    if (ready) await loadDashboard(ready.dashboardUrl);
    return false;
  }
  return true;
}

async function loadDashboard(url: string): Promise<void> {
  const target = liveWindow();
  if (!target || quitting) return;
  retryPage = undefined;
  currentView = "dashboard";
  await target.loadURL(url).catch(() => {});
}

/**
 * Refresh expired dashboard sessions. If the owner needs to supply a verification
 * code, or the saved account no longer works, leave the sign-in page open.
 */
async function signInAgain(): Promise<boolean> {
  if (!ready || ready.needsOwner || Date.now() - signedInAt < 60_000) return false;
  signedInAt = Date.now();
  signingIn = establishDashboardSession(client ? clientSession() : session.defaultSession, ready.cfg);
  return signingIn;
}

function showWindow(): void {
  const target = liveWindow();
  if (!target) return;
  if (!target.isVisible()) target.show();
  if (target.isMinimized()) target.restore();
  target.focus();
}

/** Agent already shows pending requests in its sidebar while the owner is looking at it. */
function notify(title: string, body: string): () => void {
  const target = liveWindow();
  const info = ready;
  if (quitting || !target || !info || !Notification.isSupported() ||
    (target.isFocused() && isAgentPage(target.webContents.getURL(), info.dashboardUrl))) return () => {};
  const notification = new Notification({ title, body });
  notification.on("click", () => {
    if (quitting || ready !== info || liveWindow() !== target) return;
    showWindow();
    const activity = info.dashboardUrl + "/agent/activity";
    if (target.webContents.getURL() !== activity) void loadDashboard(activity);
  });
  notification.on("failed", () => log("The system could not show an approval notification."));
  notification.show();
  return () => {
    notification.removeAllListeners("click");
    notification.close();
  };
}

// ---- orchestrator wiring --------------------------------------------------------

function wireOrchestrator(): void {
  let stopWatching: (() => void) | undefined;
  const disconnect = () => {
    ready = null;
    retryPage = undefined;
    stopWatching?.();
    stopWatching = undefined;
  };
  win?.once("closed", disconnect);
  app.once("will-quit", disconnect);
  orchestrator.on("state", (state: UiState) => {
    if (state.phase !== "ready") disconnect();
    if (quitting) return;
    refreshTray(trayDeps());
    const target = liveWindow();
    if (!target) return;
    if (state.phase !== "ready" && currentView === "dashboard") {
      void loadStatusView(); // a restart/stop/error pulls the window back to status
    } else if (currentView === "status") {
      try {
        target.webContents.send("state", statusForWindow(state));
      } catch (e) {
        // A native window can disappear during the send. Surface unrelated errors.
        if (liveWindow() === target) throw e;
        return;
      }
    }
    // Anything that needs the user should surface even after a hidden launch.
    if (
      (state.phase === "wizard" || state.phase === "credentials" || state.phase === "error") &&
      liveWindow()?.isVisible() === false
    ) {
      showWindow();
    }
  });

  orchestrator.on("ready", (info: ReadyInfo) => {
    if (quitting || !liveWindow()) return;
    disconnect();
    ready = info;
    void (async () => {
      if (!info.needsOwner) await establishDashboardSession(session.defaultSession, info.cfg);
      if (quitting || ready !== info || !liveWindow()) return;
      const destination = openAgent ? info.dashboardUrl + "/agent" : info.dashboardUrl;
      openAgent = false;
      await loadDashboard(destination);
      if (quitting || ready !== info || !liveWindow()) return;
      const recovery = process.env.SWITCHYARD_RECOVERY === "1" || process.argv.includes("--recovery");
      const controller = app.isPackaged && process.platform === "win32" && !info.needsOwner && !recovery
        ? watchComputerController(session.defaultSession, info.dashboardUrl, () => currentView === "dashboard" && !quitting, info.cfg.sessionSecret)
        : undefined;
      const stop = watchApprovals(session.defaultSession, info.dashboardUrl, notify, undefined, controller?.check);
      stopWatching = () => {
        controller?.stop();
        stop();
      };
    })();
  });
}

// ---- IPC -----------------------------------------------------------------------

// The shared Settings URL is also available to members. Ask the local dashboard
// to check the active session. Never take an origin or a role from the renderer.
async function canManageUpdates(event: Electron.IpcMainInvokeEvent): Promise<boolean> {
  const info = ready;
  if (!info || process.platform !== "win32" || !app.isPackaged || client) return false;
  const here = () => !quitting && currentView === "dashboard" && ready === info &&
    liveWindow()?.webContents === event.sender &&
    isUpdateSettingsFrame(event.senderFrame, event.sender.mainFrame, info.dashboardUrl);
  try {
    if (!here()) return false;
    const response = await event.sender.session.fetch(info.dashboardUrl + "/api/agent/assistant", {
      credentials: "include", redirect: "error", signal: AbortSignal.timeout(8_000),
    });
    await response.body?.cancel();
    return response.status === 200 && !!response.headers.get("content-type")?.startsWith("application/json") && here();
  } catch {
    return false;
  }
}

function wireIpc(): void {
  ipcMain.handle("getState", (e) => {
    if (quitting || !isTrustedIpcSender(e.senderFrame, liveWindow()?.webContents.mainFrame, STATUS_FILE_PATH)) return null;
    return statusForWindow(orchestrator.snapshot());
  });
  ipcMain.handle("action", async (e, id: unknown, payload: unknown) => {
    // Only the bundled status view may drive the setup wizard or the stack.
    if (quitting || !isTrustedIpcSender(e.senderFrame, liveWindow()?.webContents.mainFrame, STATUS_FILE_PATH)) return;
    if (typeof id !== "string") return;
    await dispatchAction(id, payload);
  });
  ipcMain.handle("updates:get", async (e) => await canManageUpdates(e) ? settings.updateChannel : null);
  ipcMain.handle("updates:versions", async (e) => {
    if (!(await canManageUpdates(e))) return null;
    return { desktop: app.getVersion(), cli: CLI_VERSION };
  });
  ipcMain.handle("updates:set", async (e, channel: unknown) => {
    if ((channel !== "stable" && channel !== "beta") || !(await canManageUpdates(e))) return null;
    await chooseUpdateChannel(trayDeps(), channel, () => canManageUpdates(e));
    return settings.updateChannel;
  });
  ipcMain.handle("updates:check", async (e) => {
    if (!(await canManageUpdates(e))) return false;
    await checkForUpdatesInteractive();
    return true;
  });
}

async function dispatchAction(id: string, payload?: unknown): Promise<void> {
  switch (id) {
    case "freshStart":
      await confirmReset();
      return;
    case "logs": {
      const file = logFilePath();
      if (file) shell.showItemInFolder(file);
      return;
    }
    case "openUrl": {
      const url = typeof payload === "string" ? payload : "";
      if (EXTERNAL_URL_ALLOWLIST.includes(url)) void shell.openExternal(url);
      return;
    }
    case "openDashboard": {
      if (ready && retryPage && currentView === "status") await loadDashboard(retryPage);
      return;
    }
    case "quit":
      app.quit();
      return;
    default:
      await orchestrator.handleAction(id, payload);
  }
}

// ---- tray ---------------------------------------------------------------------------

function trayDeps(): TrayDeps {
  return {
    getPhase: () => orchestrator.currentPhase(),
    showWindow: () => showWindow(),
    openDokploy: () => {
      const url = orchestrator.snapshot().dokployUrl;
      if (url) void shell.openExternal(url);
    },
    getSignIn: () => quitting ? undefined : ready?.cfg,
    startStack: () => void orchestrator.run(),
    stopStack: () => void orchestrator.stopStack(),
    resetStack: () => void confirmReset(),
    openLogs: () => {
      const file = logFilePath();
      if (file) shell.showItemInFolder(file);
    },
    checkForUpdates: () => void checkForUpdatesInteractive(),
    getUpdateChannel: () => process.platform === "win32" ? settings.updateChannel : undefined,
    setUpdateChannel: (channel) => {
      if (!saveSettings({ ...settings, updateChannel: channel })) {
        dialog.showErrorBox("Switchyard", "Could not save the update channel. Your previous choice is still in use.");
        return;
      }
      settings.updateChannel = channel;
      void setUpdateChannel(channel);
      // No setting is sent to the page. An open About section reads it again
      // through the same owner check, including changes made from the tray.
      const target = liveWindow();
      if (target && ready && isUpdateSettingsPage(target.webContents.getURL(), ready.dashboardUrl)) {
        target.webContents.send("updates:changed");
      }
    },
    getOpenAtLogin: () => settings.openAtLogin,
    setOpenAtLogin: (value: boolean) => {
      settings.openAtLogin = value;
      saveSettings(settings);
      applyLoginItem();
    },
    quit: () => app.quit(),
  };
}

async function confirmReset(): Promise<void> {
  if (orchestrator.isBusy()) return;
  showWindow();
  const r = await dialog.showMessageBox({
    type: "warning",
    buttons: ["Reset control plane", "Cancel"],
    defaultId: 1,
    cancelId: 1,
    title: "Reset control plane",
    message: "Delete control-plane data and reinstall?",
    detail: CONTROL_PLANE_RESET_NOTICE + " The control plane is then reinstalled from scratch.",
  });
  if (r.response === 0) void orchestrator.resetAll();
}

/** Auto-launch at login (packaged builds only), hidden into the tray. */
function applyLoginItem(): void {
  if (!app.isPackaged) return;
  app.setLoginItemSettings({
    openAtLogin: settings.openAtLogin,
    args: ["--hidden"],
  });
}

// ---- smoke mode -----------------------------------------------------------------------

function runSmoke(): void {
  const emit = (obj: Record<string, unknown>): void => {
    console.log(`SMOKE ${JSON.stringify(obj)}`);
  };
  const timeout = setTimeout(() => {
    emit({ result: "timeout" });
    app.exit(3);
  }, SMOKE_TIMEOUT_MS);

  orchestrator.on("state", (state: UiState) => {
    emit({ phase: state.phase, steps: state.steps.map((s) => `${s.id}:${s.status}`) });
    if (state.phase === "wizard" || state.phase === "credentials") {
      emit({ result: "needs-user", detail: state.wizard?.kind ?? "credentials" });
      app.exit(2);
    }
    if (state.phase === "error") {
      emit({ result: "error", title: state.error?.title, message: state.error?.message });
      app.exit(1);
    }
  });

  orchestrator.on("ready", (info: ReadyInfo) => {
    void (async () => {
      const loggedIn = await establishDashboardSession(session.defaultSession, info.cfg);
      // End-to-end proof: the minted cookie must get past the /login gate.
      let rootStatus = 0;
      try {
        const cookies = await session.defaultSession.cookies.get({
          url: info.dashboardUrl,
          name: SESSION_COOKIE,
        });
        const res = await fetch(info.dashboardUrl + "/", {
          redirect: "manual",
          headers: cookies.length ? { Cookie: `${SESSION_COOKIE}=${cookies[0]!.value}` } : {},
        });
        rootStatus = res.status;
      } catch {
        rootStatus = -1;
      }
      clearTimeout(timeout);
      const ok = loggedIn && rootStatus === 200;
      // A packaged Windows GUI process may have no stdout. Record the
      // authenticated response so CI can distinguish a real launch from
      // a second instance exiting successfully without running this check.
      log(`Desktop smoke v${DESKTOP_VERSION} autologin=${loggedIn} rootStatus=${rootStatus}`);
      emit({
        result: ok ? "ready" : "ready-degraded",
        dashboardUrl: info.dashboardUrl,
        dokployUrl: info.dokployUrl,
        autologin: loggedIn,
        rootStatus,
      });
      app.exit(ok ? 0 : 1);
    })();
  });

  void orchestrator.run();
}
