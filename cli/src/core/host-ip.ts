import { isIPv4 } from "node:net";

import { isPrivateIpv4 } from "../../../dashboard/src/lib/auto-domains.js";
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
  /** The private address that was found, but didn't replace the stored public one. */
  ignoredIp?: string;
}

/** Refresh the cached automatic value; transient metadata failures keep it. */
export async function refreshHostIp(
  cfg: SwitchyardConfig,
  detect: () => Promise<string>,
): Promise<HostIpRefresh> {
  const previousIp = cfg.hostIp;
  let detectionFailed = false;
  let ignoredIp: string | undefined;
  if (cfg.platform === "linux" && cfg.hostIpSource !== "explicit") {
    let detected = "";
    try {
      detected = await detect();
    } catch {
      // A missing command/route during boot must not clear the last good IP.
    }
    if (!isIPv4(detected)) detectionFailed = true;
    // Behind a router, or when the provider answers too slowly, only the private one is found.
    else if (cfg.hostIp && isPrivateIpv4(detected) && !isPrivateIpv4(cfg.hostIp)) ignoredIp = detected;
    else cfg.hostIp = detected;
    cfg.hostIpSource = "auto";
  }
  return {
    previousIp,
    currentIp: cfg.hostIp,
    changed: previousIp !== cfg.hostIp,
    detectionFailed,
    ...(ignoredIp ? { ignoredIp } : {}),
  };
}
