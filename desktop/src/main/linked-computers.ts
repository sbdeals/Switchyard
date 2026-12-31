import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";

const name = "Switchyard - Linked computers";

function smallFile(path: string): Buffer | undefined {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024 || relative(realpathSync(path), path)) return;
  return readFileSync(path);
}

/** Match the per-user installer's fixed locations. The manifest verifies files,
 * but can never choose what the desktop opens. A staged runtime has no launcher. */
export function linkedComputersLauncher(): string | undefined {
  try {
    const windows = process.platform === "win32";
    if (!windows && process.platform !== "darwin") return;
    const home = homedir();
    const data = windows ? process.env.LOCALAPPDATA : join(home, "Library", "Application Support");
    const programs = windows ? process.env.APPDATA : home;
    if (!data || !programs || ![data, programs].every(p => isAbsolute(p) && !p.startsWith("\\\\"))) return;

    const root = join(data, "Switchyard", "Cluster");
    const manifest = smallFile(join(root, "companion-install.json"));
    if (!manifest) return;
    const install = JSON.parse(manifest.toString("utf8"));
    if (install?.owner !== "com.switchyard.linked-computers" || !install.files) return;
    const launcher = windows
      ? join(programs, "Microsoft", "Windows", "Start Menu", "Programs", name + ".lnk")
      : join(programs, "Applications", name + ".app");
    const required = windows
      ? [launcher, join(root, "runtime", "launch.js")]
      : [join(launcher, "Contents", "Info.plist"), join(launcher, "Contents", "MacOS", "launch")];
    required.push(join(root, "runtime", "scripts", "cluster", "agent.mjs"));
    for (const file of required) {
      const bytes = smallFile(file);
      if (!bytes || install.files[file] !== createHash("sha256").update(bytes).digest("hex")) return;
    }
    return launcher;
  } catch {
    // The companion is optional and may be updating or being uninstalled.
    return;
  }
}
