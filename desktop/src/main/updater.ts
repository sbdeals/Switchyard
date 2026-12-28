import { once } from "node:events";
import { app, autoUpdater as nativeUpdater, dialog } from "electron";
import { autoUpdater } from "electron-updater";

import { log } from "./logging.js";
import type { UpdateChannel } from "./settings.js";

let check: ((interactive: boolean, channel?: UpdateChannel) => Promise<void>) | undefined;

// GitHub may fall back to latest.yml. Check the actual release before downloading.
function eligible(info: { version: string }, channel: UpdateChannel): boolean {
  const { version } = info;
  if ("tag" in info && info.tag !== `v${version}`) return false;
  return /^\d+\.\d+\.\d+$/.test(version) ||
    (channel === "beta" && /^\d+\.\d+\.\d+-beta\.(0|[1-9]\d*)$/.test(version));
}

export function initUpdater(leavePage: (current: () => boolean) => Promise<boolean>, initial: UpdateChannel = "stable"): void {
  if (!app.isPackaged || check) return;
  // Raw provider logs include signed redirect URLs, request headers and paths.
  // Log progress here instead, including native failures after the check completes.
  autoUpdater.logger = null;
  autoUpdater.on("error", () => log("updater: an update operation failed."));
  autoUpdater.autoDownload = false;
  autoUpdater.disableWebInstaller = true; // Windows releases use the full NSIS installer.

  const windows = process.platform === "win32";
  let channel: UpdateChannel = windows && initial === "beta" ? "beta" : "stable";
  let revision = 0;
  let checking = 0;
  const current = () => checking === revision && !exiting;
  let cancelDownload: (() => void) | undefined;
  let inFlight: Promise<void> | undefined;
  let interactive = false;
  let exiting = false;
  let deferred: string | undefined;

  function clearPending(): void {
    deferred = undefined;
    if (windows) autoUpdater.autoInstallOnAppQuit = false;
  }

  // NSIS registers its quit handler after this event, then rechecks the flag
  // on quit. Only a verified download on the selected channel can rearm it.
  if (windows) autoUpdater.on("update-downloaded", () => {
    autoUpdater.autoInstallOnAppQuit = current();
  });

  async function run(): Promise<void> {
    let failure = "Could not check for updates.";
    try {
      // Override both the packaged feed and the installed version's prerelease
      // default. The channel setter automatically enables downgrades.
      autoUpdater.channel = channel === "beta" ? "beta" : "latest";
      autoUpdater.allowPrerelease = channel === "beta";
      autoUpdater.allowDowngrade = false;
      log(`updater: checking GitHub Releases (${channel}) ...`);
      const result = await autoUpdater.checkForUpdates();
      if (!current()) return;
      if (!result) throw new Error("Updater unavailable");
      const version = result.updateInfo.version;
      // Respect the provider's rollout, OS support and downgrade checks.
      if (!result.isUpdateAvailable || !eligible(result.updateInfo, channel)) {
        clearPending();
        const message = `No update available for Switchyard ${app.getVersion()}.`;
        log(`updater: ${message}`);
        if (interactive) await dialog.showMessageBox({ type: "info", message });
        return;
      }

      // Never install a superseded release if its replacement fails to download.
      if (version !== deferred) clearPending();
      failure = `Could not download or verify Switchyard ${version}.`;
      log(`updater: downloading ${version} ...`);
      // A check can succeed and its separate download can still fail. On macOS
      // the ZIP goes to Squirrel for native verification before it's ready.
      const controller = new AbortController();
      cancelDownload = () => result.cancellationToken?.cancel();
      try {
        await Promise.all([
          autoUpdater.downloadUpdate(result.cancellationToken),
          process.platform === "darwin" && once(nativeUpdater, "update-downloaded", {
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30 * 60_000)]),
          }),
        ]);
      } finally {
        cancelDownload = undefined;
        controller.abort();
      }
      if (!current()) return;
      log(`updater: ${version} downloaded.`);
      if (!interactive && deferred === version) return;
      failure = "Could not restart to apply the update.";
      const { response } = await dialog.showMessageBox({
        type: "info",
        buttons: ["Restart now", "Later"],
        defaultId: 0,
        cancelId: 1,
        title: "Update ready",
        message: `Switchyard ${version} has been downloaded.`,
        detail: "Restart the app to apply it. The stack keeps running either way.",
      });
      if (!current()) return;
      if (response !== 0 || !(await leavePage(current))) {
        if (current()) deferred = version;
        return;
      }
      if (current()) {
        log(`updater: restarting to install ${version}.`);
        autoUpdater.quitAndInstall();
      }
    } catch {
      if (!current()) return;
      log(`updater: ${failure}`);
      if (interactive) {
        await dialog.showMessageBox({
          type: "warning", message: failure,
          detail: "Your installed version is unchanged. Try Check for updates again later.",
        });
      }
    }
  }

  // electron-updater shares in-flight promises. Drain the old channel before
  // checking the new one, while ordinary tray clicks join the current check.
  async function runChecks(): Promise<void> {
    try {
      do {
        checking = revision;
        await run().catch(() => log("updater: could not display the update status."));
      } while (!exiting && checking !== revision);
    } finally {
      interactive = false;
      inFlight = undefined;
    }
  }
  check = (manual, next) => {
    if (exiting) return Promise.resolve();
    if (windows && next && next !== channel) {
      channel = next;
      revision++;
      clearPending();
      cancelDownload?.();
    }
    interactive ||= manual;
    return inFlight ??= runChecks();
  };
  void check(false);
  const timer = setInterval(() => void check?.(false), 6 * 60 * 60 * 1000);
  app.once("will-quit", () => {
    exiting = true;
    clearInterval(timer);
  });
}

export async function setUpdateChannel(channel: UpdateChannel): Promise<void> {
  await check?.(true, channel);
}

export async function checkForUpdatesInteractive(): Promise<void> {
  if (check) return check(true);
  await dialog.showMessageBox({ message: "Updates only apply to the packaged app.", type: "info" })
    .catch(() => log("updater: could not display the update status."));
}
