import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Device, DeviceSnapshot, Job } from "@/lib/devices/types";
import { appLink } from "@/lib/devices/app-link";
import { MoveDialog } from "./PortableApp";
import { Work, workPlacement } from "./Work";

const id = "c335bc3d-75a5-4605-bd83-d86a868ce1b9";
const host: Device = {
  id: "one", status: "online", fingerprint: "AAAA-BBBB-CCCC-DDDD", lastSeenAt: 1,
  name: "Studio", projectIds: ["p"], roles: ["host", "pool"],
  machine: { platform: "linux", arch: "x64", cpus: 2, diskBytes: 1, freeDiskBytes: 1,
    ramBytes: 1, freeRamBytes: 1, ip: "127.0.0.1", docker: true, portable: true, slots: 2, models: [] },
};
const app: Job = {
  id, deviceId: host.id, kind: "app", projectId: "p", label: "demo:1", status: "ready", createdAt: 1,
  url: "/devices/apps/" + id, portable: true, pooled: true, savedAt: 1234, savedBytes: 1024,
};
const snapshot = (job: Job, devices: Device[]): DeviceSnapshot => ({
  devices, projects: [{ projectId: "p", name: "Project" }], audit: [], jobs: [job],
});
const render = (job = app, devices = [host]) => renderToStaticMarkup(createElement(Work, {
  busy: false, submit: vi.fn(), data: snapshot(job, devices),
}));

describe("portable app controls", () => {
  it("pins portable mode to the approved pool even when only direct workers are online", () => {
    const direct = { ...host, id: "direct", machine: { ...host.machine, portable: undefined } };
    const offline = { ...host, status: "offline" as const };
    const mixed = [direct, offline];
    expect(workPlacement(mixed, "p", "app", "")).toMatchObject({ portable: true, available: [] });
    expect(render(app, mixed)).toContain("No portable host in the pool is online");
    expect(workPlacement([direct, host], "p", "app", "")).toMatchObject({ portable: true, available: [host] });
    expect(workPlacement([host], "p", "app", host.id).portable).toBe(true);
    expect(workPlacement(mixed, "p", "app", direct.id)).toMatchObject({ portable: false, available: [direct] });
    expect(workPlacement([host], "p", "ai", "").portable).toBe(false);
    const unrelated: Device[] = [direct, { ...host, status: "revoked" }, { ...host, status: "expired" },
      { ...host, projectIds: ["elsewhere"] }, { ...host, roles: ["host"] }, { ...host, roles: ["pool"] }];
    expect(workPlacement(unrelated, "p", "app", "")).toMatchObject({ portable: false, available: [direct] });
  });

  it("shows an explicit resume instead of opening an app paused after verification lapsed", () => {
    const paused = render({ ...app, status: "queued", paused: true });
    expect(paused).toContain("Paused");
    expect(paused).toContain("Project verification expired");
    expect(paused).toContain("1 KiB");
    expect(paused).toContain(">Resume<");
    expect(paused).not.toContain("Open app");
    expect(paused).not.toContain(">Move<");
    expect(render()).not.toContain(">Resume<");
  });

  it("keeps one private link through handoff and shows the latest saved data", () => {
    const ready = render();
    expect(ready).toContain("SQLite");
    expect(ready).toContain("1 KiB");
    expect(ready).toContain("Stop app");
    expect(ready).toContain(">Move<");
    const moving = render({ ...app, moving: true, status: "running" });
    expect(moving).toContain("Moving…");
    expect(moving).not.toContain(">Move<");
    for (const html of [ready, moving]) {
      expect(html).toContain('href="' + app.url + '"');
      expect(html).toContain('rel="noopener noreferrer"');
      expect(html).toContain("Copy app link");
      expect(html).not.toContain("Preview on ");
    }
    expect(render({ ...app, moving: true, status: "queued" })).toContain("Waiting for a compatible host");
    expect(render({ ...app, status: "cancelled" })).not.toContain(app.url!);
  });

  it("restricts move destinations to other online, approved, compatible hosts", () => {
    const other = { ...host, name: "Laptop", id: "other" };
    const dialog = (devices: Device[], job = app) => renderToStaticMarkup(createElement(MoveDialog, {
      job, data: snapshot(job, devices), busy: false, submit: vi.fn(), close: vi.fn(),
    }));
    const blocked: Device[] = [
      host,
      { ...other, status: "draining" }, { ...other, status: "offline" },
      { ...other, projectIds: ["other"] }, { ...other, roles: ["pool"] },
      { ...other, machine: { ...host.machine, portable: undefined } },
    ];
    expect(dialog(blocked)).toContain("No other compatible computer");
    const available = dialog([...blocked, other]);
    expect(available).toContain("Another computer in the shared pool");
    expect(available).toContain("Move app");
    expect(available).not.toContain("Studio");
    expect(available.match(/Laptop/g)).toHaveLength(1);
    expect(dialog([other], { ...app, pooled: undefined })).not.toContain("shared pool");
    expect(dialog([{ ...other, roles: ["host"] }])).toContain("No other pool host available");
  });

  it("keeps the direct-preview confirmation step and rejects unexpected origins and paths", () => {
    const direct = { ...app, portable: undefined, url: "http://127.0.0.1:53100" };
    const html = render(direct, [{ ...host, machine: { ...host.machine, portable: undefined } }]);
    expect(html).toContain("Direct preview only");
    expect(html).toContain("Preview on Studio");
    expect(html).not.toContain(direct.url);
    expect(html).not.toContain("Open app");
    for (const url of ["http://192.168.1.9:1200", "http://10.0.0.9:1300", "http://100.64.1.1:9000", "http://172.16.1.3:8080"]) {
      expect(appLink({ ...direct, url })).toBe(url);
      expect(appLink({ ...app, url })).toBeUndefined();
    }
    for (const url of ["//other.test", "http://127.0.0.1:1000", "http://172.32.0.1:2222",
      "http://10.0.0.999:3000", app.url + "/..", app.url + "?token=secret", "javascript:alert(1)"]) {
      expect(appLink({ ...direct, url })).toBeUndefined();
      expect(appLink({ ...app, url })).toBeUndefined();
    }
  });
});
