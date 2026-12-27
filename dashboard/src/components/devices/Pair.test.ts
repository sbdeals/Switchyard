import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Device } from "@/lib/devices/types";
import { Membership, Pair } from "./Pair";

const now = 1_900_000_000_000;
const invite = { deviceId: "expected", code: "private-test-value", expiresAt: now + 60_001 };
const pending: Device = {
  id: invite.deviceId, name: "Studio", status: "pending", fingerprint: "0123-4567-89AB-CDEF",
  expiresAt: now + 600_000, lastSeenAt: now, roles: [], projectIds: [],
  machine: { platform: "linux", arch: "x64", ip: "192.0.2.40", cpus: 2, ramBytes: 1024, freeRamBytes: 512,
    diskBytes: 1024, freeDiskBytes: 512, docker: true, slots: 1, models: [] },
};
const other = { ...pending, id: "other", name: "Laptop", fingerprint: "FFFF-0000-AAAA-BBBB" };
const render = (props: Partial<ComponentProps<typeof Pair>> = {}) => renderToStaticMarkup(createElement(Pair, {
  busy: false, generate: vi.fn(), close: vi.fn(), review: vi.fn(), pending: [other], ...props,
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.stubGlobal("window", { location: new URL("https://dashboard.test") });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("pairing a computer", () => {
  it("offers optional capabilities before explicitly generating a code", () => {
    const generate = vi.fn();
    const html = render({ generate });
    expect(generate).not.toHaveBeenCalled();
    expect(html).toContain("App hosting with Docker");
    expect(html).toContain("A local model");
    expect(html).toContain("Get code");
    expect(html).not.toMatch(/checked|switchyard join|Copy pairing code|Review device/);
  });

  it("keeps the masked secret separate from the command and removes both controls at expiry and during refresh", () => {
    const html = render(invite);
    expect(html).toContain("switchyard join https://dashboard.test</code>");
    expect(html).toContain("Copy join command");
    expect(html).toContain("Show pairing code");
    expect(html).toContain("Copy pairing code");
    expect(html).toContain("1:01 left");
    expect(html).not.toContain(invite.code);
    expect(html).not.toMatch(/Review device|Laptop|--allow-apps|--ollama|--openai/);
    const refreshing = render({ ...invite, busy: true });
    vi.setSystemTime(invite.expiresAt);
    const expired = render(invite);
    expect(expired).toContain("Get new code");
    for (const view of [expired, refreshing]) {
      expect(view).not.toMatch(/switchyard join|Show pairing code|Copy pairing code|Review device/);
    }
  });

  it("blocks insecure remote setup and explains the loopback tunnel", () => {
    vi.stubGlobal("window", { location: new URL("http://dashboard.test") });
    expect(render()).not.toContain("Get code");
    expect(render(invite)).not.toMatch(/switchyard join|Copy pairing code/);
    vi.stubGlobal("window", { location: new URL("http://localhost:3001") });
    const local = render(invite);
    expect(local).toContain("switchyard join http://localhost:3001");
    expect(local).toContain("SSH");
  });

  it("uses only the invited ID and the worker’s own approval deadline after join", () => {
    vi.setSystemTime(invite.expiresAt);
    const html = render({ ...invite, pending: [other, pending] });
    expect(html).toContain("Review device");
    expect(html).toContain(pending.fingerprint);
    expect(html).toContain(pending.machine.ip);
    expect(html).not.toContain(other.fingerprint);
    expect(html).not.toMatch(/switchyard join|Copy pairing code|Get new code/);
    const used = { deviceId: invite.deviceId };
    expect(render({ ...used, pending: [pending] })).toContain("Review device");
    expect(render(used)).not.toContain("Review device");
    expect(render({ ...used, pending: [{ ...pending, status: "online" }, other] })).not.toContain("Review device");
    vi.setSystemTime(pending.expiresAt!);
    expect(render({ ...used, pending: [pending, other] })).not.toContain("Review device");
  });
});

describe("membership", () => {
  const edit = (device: Device) => renderToStaticMarkup(createElement(Membership, {
    device, projects: [{ name: "Bakery", projectId: "p" }], busy: false, submit: vi.fn(),
  }));

  it("requires the fingerprint check for first approval and retires expired requests", () => {
    const html = edit(pending);
    expect(html).toContain(pending.fingerprint);
    expect(html).toContain("The fingerprint matches the one in my terminal");
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Approve device/);
    expect(html).not.toContain("Keep current expiry");
    vi.setSystemTime(pending.expiresAt!);
    expect(edit(pending)).not.toContain("Approve device");
  });

  it("renders unfamiliar worker platforms as text, including built-in object properties", () => {
    for (const platform of ["__proto__", "toString", "constructor"]) {
      expect(edit({ ...pending, machine: { ...pending.machine, platform } })).toContain(platform);
    }
  });

  it("retains temporary membership when managing, and requires an eligible project for work", () => {
    const configured: Device = { ...pending, status: "draining", projectIds: ["p"], roles: ["host"] };
    const html = edit(configured);
    expect(html).toContain("Keep current expiry");
    expect(html).toContain("Save and resume");
    expect(html).not.toContain("The fingerprint matches");
    expect(html).not.toMatch(/<button[^>]*disabled/);
    expect(edit({ ...configured, projectIds: ["gone"] })).toMatch(/<button[^>]*disabled/);
  });
});
