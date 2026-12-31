import { join } from "node:path";

import { clipboard, dialog, Menu, nativeImage, shell, Tray } from "electron";

import { linkedComputersLauncher } from "./linked-computers.js";
import { log } from "./logging.js";
import type { Phase } from "./orchestrator.js";
import type { UpdateChannel } from "./settings.js";

export interface TrayDeps {
  getPhase(): Phase;
  showWindow(): void;
  openDokploy(): void;
  getSignIn(): { adminEmail: string; adminPassword: string } | undefined;
  startStack(): void;
  stopStack(): void;
  resetStack(): void;
  openLogs(): void;
  checkForUpdates(): void;
  getUpdateChannel(): UpdateChannel | undefined;
  setUpdateChannel(channel: UpdateChannel): void;
  getOpenAtLogin(): boolean;
  setOpenAtLogin(value: boolean): void;
  quit(): void;
}

let tray: Tray | null = null;

let choosingChannel = false;
export async function chooseUpdateChannel(deps: TrayDeps, channel: UpdateChannel, stillAllowed?: () => Promise<boolean>): Promise<void> {
  if (choosingChannel || channel === deps.getUpdateChannel()) return;
  choosingChannel = true;
  try {
    if (channel === "beta") {
      const { response } = await dialog.showMessageBox({
        type: "warning",
        title: "Switchyard",
        message: "Switch to Beta updates?",
        detail: "Beta builds get new features early and may be less reliable. Switching back to Stable waits for a newer stable release.",
        buttons: ["Use Beta", "Cancel"],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      });
      if (response !== 0 || (stillAllowed && !(await stillAllowed()))) return;
    }
    deps.setUpdateChannel(channel);
  } catch {
    dialog.showErrorBox("Switchyard", "Could not change the update channel. Try again from the tray menu.");
  } finally {
    choosingChannel = false;
    refreshTray(deps); // Undo the native radio selection on cancel or a failed save.
  }
}

// The desktop creates an account on first run. Its owner needs the password
// to turn on two-step sign-in. No renderer can request or receive this value.
let signInOpen = false;
async function showSignIn(deps: TrayDeps): Promise<void> {
  const account = deps.getSignIn();
  if (signInOpen || !account?.adminPassword) return;
  signInOpen = true;
  try {
    const { response } = await dialog.showMessageBox({
      type: "info",
      title: "Sign-in details",
      message: `Your account is ${account.adminEmail}.`,
      detail: "Use this password to sign in or set up two-step verification. Other apps may be able to read your clipboard.",
      buttons: ["Copy password", "Close"],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (response === 0 && deps.getSignIn() === account) clipboard.writeText(account.adminPassword);
  } catch {
    dialog.showErrorBox("Switchyard", "Could not copy the password. Try again from the tray menu.");
  } finally {
    signInOpen = false;
  }
}

// Keep clipboard writes in the tray. The renderer never supplies command text.
const mcpClients = [
  { name: "OpenAI Codex", command: "switchyard mcp --client codex" },
  { name: "Claude Code", command: "switchyard mcp --client claude" },
  { name: "Cursor", command: "switchyard mcp --client cursor" },
];

let setupOpen = false;

async function showMcpSetup({ name, command }: typeof mcpClients[number]): Promise<void> {
  if (setupOpen) return;
  setupOpen = true;
  const access = `Running this command gives ${name} full owner access. It can read secrets, deploy apps and remove services across your Dokploy projects.\n\n` +
    "To limit access to one project or environment, open Connect AI agent → Scoped access in the dashboard.";
  try {
    const { response } = await dialog.showMessageBox({
      type: "warning",
      title: "Switchyard",
      message: `Copy the full owner access command for ${name}?`,
      detail: `${access}\n\nFor full access, run this command with the Switchyard CLI installed, then restart ${name}.\n\n${command}`,
      buttons: ["Copy command", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (response === 0) clipboard.writeText(command);
  } catch {
    // Native dialogs can fail during shutdown, and OS clipboard access can
    // be denied. Keep native errors out of the UI and offer a manual fallback.
    dialog.showErrorBox("Switchyard", `Could not copy the setup command.\n\n${access}\n\n${command}`);
  } finally {
    setupOpen = false;
  }
}

export function createClientTray(title: string, show: () => void, quit: () => void): void {
  tray = new Tray(nativeImage.createFromPath(join(__dirname, "tray.png")));
  tray.setToolTip(title);
  tray.on("click", show);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Show", click: show },
    { label: "Quit", click: quit },
  ]));
}

export function createTray(deps: TrayDeps): void {
  const image = nativeImage.createFromPath(join(__dirname, "tray.png"));
  tray = new Tray(image);
  tray.setToolTip("Switchyard");
  tray.on("click", () => deps.showWindow());
  refreshTray(deps);
}

async function openLinkedComputers(deps: TrayDeps): Promise<void> {
  // A menu can outlive an installation. Check again at the moment of use.
  const launcher = linkedComputersLauncher();
  if (!launcher) return refreshTray(deps);
  try {
    if (!(await shell.openPath(launcher))) return;
  } catch { /* Native errors can contain paths. */ }
  log("Could not open Linked computers. Check the companion installation.");
}

/** Rebuild the context menu to match the current phase. */
export function refreshTray(deps: TrayDeps): void {
  if (!tray || tray.isDestroyed()) return;
  const phase = deps.getPhase();
  const channel = deps.getUpdateChannel();
  const idle = phase === "ready" || phase === "error" || phase === "stopped";
  tray.setToolTip(
    phase === "ready" ? "Switchyard — running" : phase === "stopped" ? "Switchyard — control plane stopped" : "Switchyard",
  );
  const menu = Menu.buildFromTemplate([
    {
      label: phase === "ready" ? "Open dashboard" : "Show Switchyard",
      click: () => deps.showWindow(),
    },
    ...(linkedComputersLauncher() ? [{
      label: "Linked computers",
      click: () => void openLinkedComputers(deps),
    }] : []),
    {
      label: "Open Dokploy in browser",
      enabled: phase === "ready",
      click: () => deps.openDokploy(),
    },
    {
      label: "Show sign-in details…",
      enabled: phase === "ready",
      click: () => void showSignIn(deps),
    },
    {
      label: "Connect AI agent (MCP, full owner access)",
      submenu: mcpClients.map((client) => ({
        label: `${client.name}…`,
        click: () => void showMcpSetup(client),
      })),
    },
    { type: "separator" },
    {
      label: phase === "stopped" ? "Start control plane" : "Restart / converge",
      enabled: idle,
      click: () => deps.startStack(),
    },
    {
      label: "Stop control plane",
      enabled: phase === "ready" || phase === "error",
      click: () => deps.stopStack(),
    },
    {
      label: "Reset control plane…",
      enabled: idle,
      click: () => deps.resetStack(),
    },
    { type: "separator" },
    {
      label: "Start at login",
      type: "checkbox",
      checked: deps.getOpenAtLogin(),
      click: (item) => deps.setOpenAtLogin(item.checked),
    },
    { label: "View logs", click: () => deps.openLogs() },
    ...(channel ? [{
      label: `Update channel (${channel === "beta" ? "Beta" : "Stable"})`,
      submenu: (["stable", "beta"] as const).map((value) => ({
        label: value === "beta" ? "Beta" : "Stable",
        type: "radio" as const,
        checked: channel === value,
        click: () => void chooseUpdateChannel(deps, value),
      })),
    }] : []),
    { label: "Check for updates…", click: () => deps.checkForUpdates() },
    { type: "separator" },
    { label: "Quit (stack keeps running)", click: () => deps.quit() },
  ]);
  tray.setContextMenu(menu);
}
