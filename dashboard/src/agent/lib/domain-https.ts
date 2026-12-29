/** Host syntax only: DNS and ACME reachability still need to be configured. */
export function isPublicCertificateHost(host: string): boolean {
  const name = host.trim().toLowerCase().replace(/\.$/, "");
  if (!name.includes(".") || name.length > 253) return false;
  if (/(^|\.)(localhost|local|test|internal|lan|invalid|example|home\.arpa)$/.test(name)) return false;
  const labels = name.split(".");
  // Numeric TLDs also exclude IPv4; colons/brackets exclude IPv6 below.
  return !/^\d+$/.test(labels[labels.length - 1]) &&
    labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

export function hasPublicLetsEncryptEmail(email: unknown): boolean {
  if (typeof email !== "string") return false;
  const match = /^[^\s@]+@([^\s@]+)$/.exec(email.trim());
  return !!match && isPublicCertificateHost(match[1]);
}

export function domainHttpsDefaults(host: string, configured: boolean | null) {
  if (!host.trim()) {
    return { https: false, hint: "A secure connection (https) is possible for an address on the internet, such as shop.example.com." };
  }
  if (!isPublicCertificateHost(host)) {
    return { https: false, hint: "Without https: nobody can get a certificate for an address that only works in your home or office." };
  }
  if (configured !== true) {
    return {
      https: false,
      hint: configured === false
        ? "Without https: Dokploy needs an email address first, for the certificates from Let's Encrypt. It is set in Dokploy itself, under Settings, Web Server."
        : "Without https: Switchyard couldn't find out whether Dokploy can get certificates.",
    };
  }
  return { https: true, hint: "For https, the address has to lead to this computer, and its ports 80 and 443 have to be open to the internet." };
}

/** A checked toggle is the only opt-in to requesting a new certificate. */
export function domainTlsOptions(https: boolean): { https: boolean; certificateType: "letsencrypt" | "none" } {
  return { https: https === true, certificateType: https === true ? "letsencrypt" : "none" };
}

/** Prefer usable HTTPS, then HTTP, before a local domain with an unissuable cert. */
export function preferredPublicDomain<T extends { host: string; https: boolean; certificateType: string; off?: true }>(
  all: T[],
): T | undefined {
  const domains = all.filter(({ off }) => !off);
  return domains.find((d) => d.https && (d.certificateType === "custom" || isPublicCertificateHost(d.host))) ??
    domains.find((d) => !d.https) ?? domains[0];
}
