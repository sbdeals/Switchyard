import { describe, expect, it } from "vitest";
import { isHostIpv4, parseAutoDomainHost, replaceAutoDomainIp } from "./auto-domains";

describe("auto domain recognition", () => {
  it.each(["sslip.io", "traefik.me"])("recognizes only generated dashed %s hosts", (suffix) => {
    expect(parseAutoDomainHost(`app-xyz-1a2b3c-35-243-232-60.${suffix}`)?.ip).toBe("35.243.232.60");
    expect(parseAutoDomainHost(`app-xyz-1a2b3c.35.243.232.60.${suffix}`)?.ip).toBe("35.243.232.60");
  });

  it.each([
    "example.com", "custom.sslip.io", "custom.traefik.me",
    "shop-35-243-232-60.sslip.io", "35-243-232-60.sslip.io",
    "shop-zzzzzz-35-243-232-60.sslip.io", "shop-abc-35-243-232-60.sslip.io",
    "shop-1a2b3c-256-243-232-60.sslip.io", "shop-1a2b3c-035-243-232-60.sslip.io",
    "shop-1a2b3c-127-0-0-1.sslip.io", "shop-1a2b3c-0-0-0-0.sslip.io",
    "shop-1a2b3c-35-243-232-60.sslip.io.attacker.test",
    "nested.shop-1a2b3c-35-243-232-60.sslip.io",
    "shop.35.243.232.60.sslip.io", "shop.35.243.232.60.traefik.me",
    "https://shop-1a2b3c-35-243-232-60.sslip.io",
    "shop-1a2b3c-35-243-232-60.sslip.io:443",
    "shop-1a2b3c-35-243-232-60.sslip.io/path",
    "shop-1a2b3c-35-243-232-60.sslip.io ",
  ])("does not treat a custom or invalid hostname as auto-generated: %s", (host) => {
    expect(parseAutoDomainHost(host)).toBeNull();
    expect(replaceAutoDomainIp(host, "34.24.115.174")).toBeNull();
  });

  it("requires exact stored appName provenance for older dotted fallbacks", () => {
    const host = "my-app-qwerty.35.243.232.60.sslip.io";
    expect(parseAutoDomainHost(host)).toBeNull();
    expect(parseAutoDomainHost(host, "my-app")).toBeNull();
    expect(parseAutoDomainHost(host, "my-app-qwerty")?.ip).toBe("35.243.232.60");
    // Switchyard's no-token legacy fallback used sslip.io only.
    expect(parseAutoDomainHost("my-app-qwerty.35.243.232.60.traefik.me", "my-app-qwerty")).toBeNull();
  });

  it("rejects labels beyond DNS limits", () => {
    expect(parseAutoDomainHost(`${"a".repeat(60)}-abcdef-35-243-232-60.sslip.io`)).toBeNull();
  });
});

describe("IP replacement", () => {
  it.each(["sslip.io", "traefik.me"])("preserves the generated name and %s suffix", (suffix) => {
    const host = `app-xyz-1a2b3c-35-243-232-60.${suffix}`;
    const updated = replaceAutoDomainIp(host, "34.148.63.51");
    expect(updated).toBe(`app-xyz-1a2b3c-34-148-63-51.${suffix}`);
    expect(replaceAutoDomainIp(updated!, "34.24.115.174"))
      .toBe(`app-xyz-1a2b3c-34-24-115-174.${suffix}`);
  });

  it("retains dotted format and original hostname casing", () => {
    expect(replaceAutoDomainIp("My-App-Qwerty.35.243.232.60.SSLIP.IO", "34.24.115.174", "my-app-qwerty"))
      .toBe("My-App-Qwerty.34.24.115.174.SSLIP.IO");
  });

  it.each(["", "hostname", "::1", "1.2.3", "1.2.3.999", "01.2.3.4", "127.0.0.1", "0.0.0.0", "224.0.0.1", "1.2.3.4/path"])("rejects an invalid target IP %s", (ip) => {
    expect(isHostIpv4(ip)).toBe(false);
    expect(replaceAutoDomainIp("app-abcdef-35-243-232-60.sslip.io", ip)).toBeNull();
  });

  it.each(["10.0.0.4", "100.64.0.1", "169.254.1.1", "172.16.0.1", "172.31.255.254", "192.168.1.20"])(
    "keeps a public address when the server only knows its private one, %s", (ip) => {
      for (const host of ["app-abcdef-35-243-232-60.sslip.io", "app-abcdef.35.243.232.60.traefik.me"]) {
        expect(replaceAutoDomainIp(host, ip)).toBe(host);
      }
      expect(replaceAutoDomainIp("app-abcdef-10-9-8-7.sslip.io", ip)).toBe(`app-abcdef-${ip.replaceAll(".", "-")}.sslip.io`);
      expect(replaceAutoDomainIp(`app-abcdef-${ip.replaceAll(".", "-")}.sslip.io`, "35.243.232.60")).toBe("app-abcdef-35-243-232-60.sslip.io");
    },
  );

  it("is idempotent when the generated IP is current", () => {
    const host = "app-abcdef-34-24-115-174.sslip.io";
    expect(replaceAutoDomainIp(host, "34.24.115.174")).toBe(host);
  });
});
