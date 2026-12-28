/** What this computer's Docker can do to lead one app to another. */
import "server-only";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const read = (file: string): Buffer | null => { try { return readFileSync(file); } catch { return null; } };
let known: boolean | undefined;

/**
 * Docker Swarm gives every service one address and spreads the visits with a
 * part of the Linux kernel (IPVS). Some kernels are built without it, and then
 * nothing ever answers at that address. Only a kernel that says so itself
 * counts: elsewhere the part is simply loaded when it is first needed.
 */
export function lacksServiceAddresses(): boolean {
  const said = process.env.SWITCHYARD_NO_IPVS;
  if (said) return said === "1";
  return (known ??= read("/proc/net/ip_vs") === null && saysNo(read("/proc/config.gz")));
}

function saysNo(config: Buffer | null): boolean {
  if (!config) return false;
  try { return /^# CONFIG_IP_VS is not set$/m.test(gunzipSync(config).toString("utf8")); } catch { return false; }
}
