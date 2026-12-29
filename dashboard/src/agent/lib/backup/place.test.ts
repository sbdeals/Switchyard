import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const docker = vi.hoisted(() => ({ system: "Ubuntu 24.04" }));
vi.mock("dockerode", () => ({ default: class { info = async () => ({ OperatingSystem: docker.system }); } }));
import { closeDb } from "../core/db";
import { changeSettings } from "../core/settings";
import { checkFolder, placeOf } from "./place";

afterEach(() => { closeDb(); docker.system = "Ubuntu 24.04"; delete (globalThis as Record<string, unknown>).__switchyardDesktop; });

describe("where copies go", () => {
  it("a folder on Linux, among Docker's own files where there is no such folder, or the one the owner chose", async () => {
    expect(await placeOf("")).toEqual({ source: "/var/lib/switchyard/backups", shown: "/var/lib/switchyard/backups", chosen: false, hidden: false });
    expect(await placeOf("/mnt/usb/copies")).toEqual({ source: "/mnt/usb/copies", shown: "/mnt/usb/copies", chosen: true, hidden: false });
    delete (globalThis as Record<string, unknown>).__switchyardDesktop; docker.system = "Docker Desktop";
    expect(await placeOf("")).toMatchObject({ source: "switchyard-backups", chosen: false, hidden: true });
  });

  it("a folder of Windows is found where Docker sees it", async () => {
    expect(await placeOf("D:\\Copies\\Home")).toEqual({ source: "/run/desktop/mnt/host/d/Copies/Home", shown: "D:\\Copies\\Home", chosen: true, hidden: false });
    expect(checkFolder("d:/Copies/")).toBe("D:\\Copies");
  });

  it("only takes a whole path, and none that can't work", () => {
    expect(checkFolder("  /mnt/usb//copies/ ")).toBe("/mnt/usb/copies");
    expect(checkFolder("")).toBe("");
    expect(checkFolder("/var/lib/switchyard/backups/")).toBe("");
    for (const wrong of ["copies", "~/copies", "/", "/etc", "/etc/dokploy/copies", "/var/lib/docker/x", "/proc", "/dev/sdb1", "/mnt/../etc", "/mnt/a\nb", "C:\\", "C:\\Windows\\x", `/${"x".repeat(600)}`]) {
      expect(() => checkFolder(wrong), wrong).toThrow();
    }
    expect(() => checkFolder("copies")).toThrow(/whole path/);
  });

  it("nowhere the assistant can look", () => {
    changeSettings("assistant", { name: "Friday", folders: [{ name: "Papers", path: "/mnt/usb/Papers", write: false, uid: 0, gid: 0 }] });
    for (const one of ["/mnt/usb/Papers", "/mnt/usb/papers/copies", "/mnt/usb"]) {
      expect(() => checkFolder(one), one).toThrow("Friday can read /mnt/usb/Papers, and all of your passwords are in the backups. Choose another folder for them, or close that one for Friday first.");
    }
    expect([checkFolder("/mnt/usb/Copies"), checkFolder("")]).toEqual(["/mnt/usb/Copies", ""]);
  });
});
