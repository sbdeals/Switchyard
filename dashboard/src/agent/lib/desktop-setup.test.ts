import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const docker = vi.hoisted(() => ({
  availability: vi.fn(), installed: vi.fn(), wait: vi.fn(), install: vi.fn(), mac: vi.fn(), download: vi.fn(),
}));

vi.mock("../../../../desktop/src/main/logging.js", () => ({ log: vi.fn(), onLog: vi.fn(), recentLogs: () => [] }));
vi.mock("../../../../desktop/src/main/prereqs.js", async (original) => ({
  ...await original<object>(), augmentPath: vi.fn(), launchDockerDesktop: vi.fn(), dockerDesktopInstalled: docker.installed,
  waitDockerReady: docker.wait, downloadInstaller: docker.download, runInstallerWindows: docker.install, installMacDmg: docker.mac,
}));
vi.mock("../../../../cli/src/core/docker.js", async (original) => ({
  ...await original<object>(), dockerAvailability: docker.availability, withDesktopDockerContext: (start: () => Promise<void>) => start(),
  probeDocker: async () => ({ availability: await docker.availability() }),
  desktopEngineName: async () => "Docker Desktop",
}));
vi.mock("../../../../cli/src/platform/desktop-swarm.js", () => ({
  ensureDesktopSwarm: async () => { throw new Error("That is as far as this test goes."); },
}));

import { Orchestrator, type UiState } from "../../../../desktop/src/main/orchestrator";

let dir = "";
const { platform } = process;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "desktop-setup-"));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ platform: "docker-desktop" }));
  vi.stubEnv("SWITCHYARD_CONFIG", join(dir, "config.json"));
  docker.installed.mockReturnValue(false);
});
afterEach(() => {
  Object.defineProperty(process, "platform", { value: platform });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  rmSync(dir, { recursive: true });
});

/** Every view that the person sees, one after the other. They click on `buttons` in this order. */
async function setUp(on: NodeJS.Platform, buttons: string[]): Promise<string[]> {
  Object.defineProperty(process, "platform", { value: on });
  const app = new Orchestrator();
  const seen: string[] = [];
  let stuck: (reason: Error) => void;
  const tooManyClicks = new Promise<never>((_, reject) => { stuck = reject; });
  app.on("state", ({ phase, wizard, steps }: UiState) => {
    const active = steps.find((step) => step.status === "active");
    const view = phase === "wizard" ? [wizard!.kind, wizard!.progress, wizard!.message].filter((part) => part !== undefined).join(" ")
      : phase === "starting" ? `starting: ${[active?.label, active?.note].filter(Boolean).join(", ")}` : phase;
    if (view === seen.at(-1)) return;
    seen.push(view);
    if (phase !== "wizard" || ["downloading", "installing"].includes(wizard!.kind)) return;
    const button = buttons.shift();
    if (button) queueMicrotask(() => void app.handleAction(button));
    else stuck(new Error(`It asks for one more click:\n${seen.join("\n")}`));
  });
  await Promise.race([app.run(), tooManyClicks]);
  expect(buttons).toEqual([]);
  return seen;
}

const LOOKS = "starting: Container engine";
const STARTS = `${LOOKS}, starting Docker Desktop ...`;
const GOES_ON = "starting: Core services — Dokploy and Postgres, checking Docker Swarm manager ...";

it("installs Docker Desktop on Windows, with one click for each try", async () => {
  docker.availability.mockResolvedValue("no-cli");
  docker.download.mockImplementation(async (progress: (fraction: number) => void) => { progress(0.5); return "installer.exe"; });
  docker.install.mockResolvedValueOnce(1).mockImplementationOnce(async () => { docker.availability.mockResolvedValue("no-daemon"); return 0; });
  docker.wait.mockResolvedValue(true);

  expect(await setUp("win32", ["installDocker", "installDocker"])).toEqual([
    "starting: ", LOOKS, "docker-missing", "downloading 0", "downloading 0.5", "installing",
    LOOKS, "docker-missing The installation ended with error 1. Try again, or install Docker Desktop yourself and then check again.",
    "downloading 0", "downloading 0.5", "installing",
    LOOKS, STARTS, "starting: ", GOES_ON, "error",
  ]);
});

it("downloads the installer, and says when that isn't possible", async () => {
  const { downloadInstaller } = await vi.importActual<typeof import("../../../../desktop/src/main/prereqs")>("../../../../desktop/src/main/prereqs");
  const file = Buffer.alloc(300_000, "x");
  vi.stubGlobal("fetch", async () => new Response(file, { headers: { "content-length": String(file.length) } }));
  const progress = vi.fn();
  const temp = platform === "win32" ? "TEMP" : "TMPDIR";
  vi.stubEnv(temp, dir);
  expect(tmpdir()).toBe(dir);
  expect(readFileSync(await downloadInstaller(progress))).toEqual(file);
  expect(progress).toHaveBeenLastCalledWith(1);

  vi.stubEnv(temp, join(dir, "not-there")); // Like a full disk, this only shows while writing.
  await expect(downloadInstaller(progress)).rejects.toThrow("ENOENT");
});

it("tells when Windows needs a restart", async () => {
  docker.availability.mockResolvedValue("no-cli");
  docker.install.mockImplementation(async () => { docker.availability.mockResolvedValue("ok"); return 3010; });
  expect(await setUp("win32", ["installDocker", "recheckDocker"])).toEqual([
    "starting: ", LOOKS, "docker-missing", "downloading 0", "installing",
    "reboot-required Docker Desktop is installed. Now Windows needs a restart. After that, open Switchyard again: it goes on from here.",
    LOOKS, "starting: ", GOES_ON, "error",
  ]);
});

it("installs Docker Desktop on a Mac, where a person may have to drag it into its place", async () => {
  docker.availability.mockResolvedValue("no-cli");
  docker.download.mockRejectedValueOnce(new Error("fetch failed")).mockResolvedValue("Docker.dmg");
  docker.mac.mockImplementation(async () => {
    docker.installed.mockReturnValue(true);
    docker.availability.mockResolvedValue("no-daemon");
    return "manual";
  });
  docker.wait.mockResolvedValueOnce(false).mockResolvedValue(true);

  expect(await setUp("darwin", ["installDocker", "installDocker", "recheckDocker", "recheckDocker"])).toEqual([
    "starting: ", LOOKS, "docker-missing", "downloading 0",
    LOOKS, "docker-missing The download didn't work (fetch failed). Check your internet connection and try again, or install Docker Desktop yourself and then check again.",
    "downloading 0", "install-manual A window with Docker is open. Drag it into Applications, then click Continue.",
    LOOKS, STARTS, "start-failed It didn't answer for 4 minutes. Open Docker Desktop yourself, and answer what it asks the first time. Then try again.",
    STARTS, LOOKS, STARTS, "starting: ", GOES_ON, "error",
  ]);
});
