/** Who can open an address: only this computer, the home or office, or everybody. */
import { isHostIpv4, isPrivateIpv4, parseAutoDomainHost } from "./auto-domains";

export type Reach = "computer" | "home" | "internet";

export function reachOf(host: string): Reach {
  if (/(^|\.)localhost$|^127\.|^\[?::1\]?$/i.test(host)) return "computer";
  // Dokploy's own page can hand out such a name. It leads to whichever computer opens it.
  if (/(^|[.-])127([.-])\d{1,3}\2\d{1,3}\2\d{1,3}\.(sslip\.io|traefik\.me)$/i.test(host)) return "computer";
  if (/\.(local|lan|home|internal|home\.arpa|fritz\.box)$/i.test(host) || !host.includes(".")) return "home";
  const ip = parseAutoDomainHost(host)?.ip ?? (isHostIpv4(host) ? host : undefined);
  return ip && isPrivateIpv4(ip) ? "home" : "internet";
}

export const reachWords: Record<Reach, string> = {
  computer: "Only this computer can open it.",
  home: "Only people in your home or office network can open it.",
  internet: "Anybody on the internet who knows the address can open it.",
};

export const FOR_CUSTOMERS = "https://github.com/sbdeals/switchyard/blob/main/docs/agent/dashboard-guide.md#so-that-your-customers-can-open-it";
