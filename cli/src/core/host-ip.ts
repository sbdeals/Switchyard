import { isIPv4 } from "node:net";

import { coerceConfigValue, type SwitchyardConfig } from "./config.js";

/** Explicit CLI/config writes pin the value; clearing it resumes detection. */
export function setHostIp(cfg: SwitchyardConfig, hostIp: string): void {
  coerceConfigValue("hostIp", hostIp);
  cfg.hostIp = hostIp;
  cfg.hostIpSource = hostIp ? "explicit" : "auto";
}

export interface HostIpRefresh {
  previousIp: string;
  currentIp: string;
  changed: boolean;
  detectionFailed: boolean;
}

/** Refresh the cached automatic value; transient metadata failures keep it. */
export async function refreshHostIp(
  cfg: SwitchyardConfig,
  detect: () => Promise<string>,
): Promise<HostIpRefresh> {
  const previousIp = cfg.hostIp;
  let detectionFailed = false;
  if (cfg.platform === "linux" && cfg.hostIpSource !== "explicit") {
    let detected = "";
    try {
      detected = await detect();
    } catch {
      // A missing command/route during boot must not clear the last good IP.
    }
    if (isIPv4(detected)) cfg.hostIp = detected;
    else detectionFailed = true;
    cfg.hostIpSource = "auto";
  }
  return {
    previousIp,
    currentIp: cfg.hostIp,
    changed: previousIp !== cfg.hostIp,
    detectionFailed,
  };
}
