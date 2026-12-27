import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Device, DeviceSnapshot } from "@/lib/devices/types";
import { Devices, sameMembership } from "./Devices";
import { MachineDetails, MachineList } from "./MachineList";

const now = 1_900_000_000_000;
const host: Device = {
  id: "one", status: "online", fingerprint: "0123-4567-89AB-CDEF", lastSeenAt: now,
  name: "Studio", projectIds: ["p"], roles: ["host"],
  machine: { platform: "darwin", arch: "arm64", cpus: 8, diskBytes: 2 ** 39, freeDiskBytes: 2 ** 38,
    ramBytes: 2 ** 34, freeRamBytes: 2 ** 33, ip: "192.0.2.41", docker: true, portable: true, slots: 2, models: ["demo"] },
};
const pending: Device = { ...host, id: "two", name: "Laptop", roles: [], projectIds: [], status: "pending" };
const offline: Device = { ...host, id: "three", name: "Server", roles: ["failover"], status: "offline" };
const projects = [{ projectId: "p", name: "Bakery" }];
function list(devices: Device[], snapshot: Partial<DeviceSnapshot> = {}) {
  return renderToStaticMarkup(createElement(MachineList, {
    data: { devices, jobs: [], audit: [], projects, ...snapshot }, readAt: now,
    pair: vi.fn(), preview: vi.fn(), history: vi.fn(), open: vi.fn(),
  }));
}
const details = (device: Device) => renderToStaticMarkup(createElement(MachineDetails, { device, projects, open: vi.fn() }));

describe("Computers", () => {
  it("keeps existing links under their shorter labels", () => {
    const nav = renderToStaticMarkup(createElement(Devices));
    for (const [id, label] of [["machines", "Computers"], ["work", "Jobs"], ["members", "Access"], ["ai", "Models"]]) {
      expect(nav).toMatch(new RegExp('href="#' + id + '"[^>]*>' + label + '</a>'));
    }
    expect(nav.match(/aria-current="page"/g)).toHaveLength(1);
  });

  it("shows one pairing entry point and excludes ended memberships", () => {
    const html = list([{ ...host, status: "expired" }, { ...offline, status: "revoked" }]);
    expect(html).toContain("No computers paired");
    expect(html.match(/Pair computer/g)).toHaveLength(1);
    expect(html).not.toMatch(/Details for|Preview|Revoke|Review/);
  });

  it("leaves metrics, address, fingerprint and destructive controls for details", () => {
    const html = list([host, pending, offline]);
    for (const field of ["3 computers", "Details for Studio", "Bakery · Apps", "Bakery · Standby", "No access", "Review", "Last seen"]) {
      expect(html).toContain(field);
    }
    const expanded = details(host);
    for (const field of [host.fingerprint, host.machine.ip, "Memory", "Storage", "Portable apps", "demo", "Revoke", "Drain"]) {
      expect(html).not.toContain(field);
      expect(expanded).toContain(field);
    }
    expect(details(offline)).not.toContain("Drain");
    expect(details({ ...host, status: "draining" })).toContain("Manage and resume");
    expect(details(pending)).not.toMatch(/Revoke|Drain/);
  });

  it("offers Preview only on an approved online Docker host with a visible project", () => {
    expect(list([host])).toContain("Preview");
    expect(list([host], { projects: [] })).not.toContain("Preview");
    for (const device of [pending, offline, { ...host, status: "draining" }, { ...host, roles: [] },
      { ...host, roles: ["pool", "delegate", "failover"] }, { ...host, projectIds: ["other"] },
      { ...host, machine: { ...host.machine, docker: false, portable: undefined } }] satisfies Device[]) {
      expect(list([device])).not.toContain("Preview");
    }
  });

  it("preserves the daily sign-in warning and shows history on demand", () => {
    const audit = [{ actor: host.id, action: "approved", target: host.id, at: now }];
    const html = list([host], { inventory: { automatic: false, checkedAt: now }, audit });
    expect(html).toContain("Sign in and open Devices daily");
    expect(html).toContain("History");
    expect(html).not.toContain("approved");
    expect(list([], { inventory: { automatic: true, checkedAt: now } })).toContain("Access checked just now");
    expect(list([], { inventory: { automatic: true } })).not.toContain("just now");
  });

  it("invalidates decisions when identity or access changes, while allowing telemetry updates", () => {
    expect(sameMembership(host, { ...host, lastSeenAt: now + 1, machine: { ...host.machine, freeRamBytes: 0 } })).toBe(true);
    for (const change of [{ status: "expired" }, { status: "pending" }, { fingerprint: "different" }, { id: "other" },
      { machine: { ...host.machine, ip: "192.0.2.42" } }, { expiresAt: now + 1 }, { roles: [] }, { projectIds: ["other"] }] satisfies Partial<Device>[]) {
      expect(sameMembership(host, { ...host, ...change })).toBe(false);
    }
  });
});
