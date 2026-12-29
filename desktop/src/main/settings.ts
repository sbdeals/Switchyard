/**
 * Desktop-only preferences, stored NEXT TO the CLI's config.json (same
 * %APPDATA%/switchyard folder) but in a separate file so the CLI's
 * config-hash/idempotence story is untouched.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { configPath } from "../../../cli/src/core/config.js";

export type UpdateChannel = "stable" | "beta";

export interface DesktopSettings {
  /** Launch the app (hidden, tray-only) when the user logs in. */
  openAtLogin: boolean;
  updateChannel: UpdateChannel;
}

const DEFAULTS: DesktopSettings = { openAtLogin: true, updateChannel: "stable" };

export function desktopSettingsPath(): string {
  return join(dirname(configPath()), "desktop.json");
}

export function loadSettings(): DesktopSettings {
  const path = desktopSettingsPath();
  if (!existsSync(path)) return { ...DEFAULTS };
  try {
    const saved = JSON.parse(readFileSync(path, "utf8")) as Partial<DesktopSettings>;
    return { ...DEFAULTS, ...saved, updateChannel: saved.updateChannel === "beta" ? "beta" : "stable" };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveSettings(settings: DesktopSettings): boolean {
  const path = desktopSettingsPath();
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(settings, null, 2) + "\n", "utf8");
    return true;
  } catch {
    return false;
  }
}
