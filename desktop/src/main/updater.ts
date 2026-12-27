import { once } from "node:events";
import { app, autoUpdater as nativeUpdater, dialog } from "electron";
import { autoUpdater } from "electron-updater";

import { log } from "./logging.js";

let check: ((interactive: boolean) => Promise<void>) | undefined;

export function initUpdater(leavePage: () => Promise<boolean>): void {
  if (!app.isPackaged || check) return;
  // Raw provider logs include signed redirect URLs, request headers and paths.
  // Log progress here instead, including native failures after the check completes.
  autoUpdater.logger = null;
  autoUpdater.on("error", () => log("updater: an update operation failed."));
  autoUpdater.autoDownload = true;
  autoUpdater.disableWebInstaller = true; // Windows releases use the full NSIS installer.

  let inFlight: Promise<void> | undefined;
  let interactive = false;
  let exiting = false;
  let deferred: string | undefined;

  async function run(): Promise<void> {
    let failure = "Could not check for updates.";
    try {
      log("updater: checking GitHub Releases ...");
      const result = await autoUpdater.checkForUpdates();
      if (!result) throw new Error("Updater unavailable");
      const version = result.updateInfo.version;
      // Respect the provider's rollout, OS support and downgrade checks.
      if (!result.isUpdateAvailable) {
        const message = `No update available for Switchyard ${app.getVersion()}.`;
        log(`updater: ${message} Published version: ${version}.`);
        if (interactive && !exiting) await dialog.showMessageBox({ type: "info", message });
        return;
      }

      failure = `Could not download or verify Switchyard ${version}.`;
      log(`updater: downloading ${version} ...`);
      if (!result.downloadPromise) throw new Error("Download unavailable");
      // A check can succeed and its separate download can still fail. On macOS
      // the ZIP goes to Squirrel for native verification before it's ready.
      const controller = new AbortController();
      try {
        await Promise.all([
          result.downloadPromise,
          process.platform === "darwin" && once(nativeUpdater, "update-downloaded", {
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30 * 60_000)]),
          }),
        ]);
      } finally {
        controller.abort();
      }
      log(`updater: ${version} downloaded.`);
      if (exiting || (!interactive && deferred === version)) return;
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
      if (response !== 0 || exiting || !(await leavePage())) {
        deferred = version;
        return;
      }
      if (!exiting) {
        log(`updater: restarting to install ${version}.`);
        autoUpdater.quitAndInstall();
      }
    } catch {
      log(`updater: ${failure}`);
      if (interactive && !exiting) {
        await dialog.showMessageBox({
          type: "warning", message: failure,
          detail: "Your installed version is unchanged. Try Check for updates again later.",
        });
      }
    }
  }

  // A tray click during the initial or periodic check joins the same download
  // and gets its outcome, with at most one restart prompt.
  check = (manual) => {
    if (exiting) return Promise.resolve();
    interactive ||= manual;
    return inFlight ??= run()
      .catch(() => log("updater: could not display the update status."))
      .finally(() => { interactive = false; inFlight = undefined; });
  };
  void check(false);
  const timer = setInterval(() => void check?.(false), 6 * 60 * 60 * 1000);
  app.once("will-quit", () => {
    exiting = true;
    clearInterval(timer);
  });
}

export async function checkForUpdatesInteractive(): Promise<void> {
  if (check) return check(true);
  await dialog.showMessageBox({ message: "Updates only apply to the packaged app.", type: "info" })
    .catch(() => log("updater: could not display the update status."));
}
