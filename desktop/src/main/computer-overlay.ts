import { join } from "node:path";
import { BrowserWindow, globalShortcut, powerMonitor, screen } from "electron";

/** The warning is owned by the desktop, independent of the main window and
 * its sign-in cookies. Only this local panel can signal a Stop click. */
export function showComputerOverlay(name: string, cancel: () => void) {
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const width = Math.min(400, area.width - 16);
  const height = 68;
  if (width < 350 || area.height < height + 20) throw Error("No room for computer control.");
  const panel = new BrowserWindow({
    width, height,
    x: area.x + Math.round((area.width - width) / 2), y: area.y + area.height - height - 16,
    show: false, frame: false, transparent: true, hasShadow: false, alwaysOnTop: true,
    focusable: false, skipTaskbar: true, resizable: false, movable: false,
    fullscreenable: false, maximizable: false, minimizable: false,
    webPreferences: {
      preload: join(__dirname, "computer-overlay.cjs"), partition: "computer-overlay",
      nodeIntegration: false, sandbox: true, contextIsolation: true, devTools: false,
      backgroundThrottling: false,
    },
  });
  let closed = false;
  let bound = false;
  let stopping = false;
  const cancelIfActive = () => { if (!closed && !stopping) cancel(); };
  const release = () => {
    if (bound) globalShortcut.unregister("Escape");
    bound = false;
    powerMonitor.removeListener("suspend", cancelIfActive);
    powerMonitor.removeListener("lock-screen", cancelIfActive);
  };
  const visible = () => !closed && !stopping && bound && !panel.isDestroyed() &&
    panel.isVisible() && panel.isAlwaysOnTop() && !panel.isMinimized() && globalShortcut.isRegistered("Escape");

  const ready = new Promise<boolean>((resolve) => {
    const timeout = setTimeout(() => resolve(false), 4_000);
    const finish = (ok: boolean) => { clearTimeout(timeout); resolve(ok); };
    const web = panel.webContents;
    web.setWindowOpenHandler(() => ({ action: "deny" }));
    web.on("will-navigate", (event) => event.preventDefault());
    web.on("render-process-gone", cancelIfActive);
    web.on("unresponsive", cancelIfActive);
    panel.on("hide", cancelIfActive);
    panel.on("closed", cancelIfActive);
    powerMonitor.on("suspend", cancelIfActive);
    powerMonitor.on("lock-screen", cancelIfActive);
    web.ipc.on("controller:stop", (event) => {
      if (event.senderFrame === web.mainFrame) cancelIfActive();
    });
    web.ipc.once("controller:painted", (event) => {
      if (closed || stopping || event.senderFrame !== web.mainFrame) return finish(false);
      try {
        panel.setAlwaysOnTop(true, "screen-saver");
        bound = globalShortcut.register("Escape", cancelIfActive);
        if (bound) panel.showInactive();
        finish(visible());
      } catch {
        finish(false);
      }
    });
    void panel.loadFile(join(__dirname, "computer-overlay.html")).then(() => {
      if (!closed && !stopping) web.send("controller:show", name);
    }).catch(() => finish(false));
  });
  return {
    ready, visible,
    stopping() {
      stopping = true;
      release();
      if (!panel.isDestroyed() && !panel.webContents.isDestroyed()) panel.webContents.send("controller:stopping");
    },
    close() {
      closed = true;
      release();
      if (!panel.isDestroyed()) panel.destroy();
    },
  };
}
