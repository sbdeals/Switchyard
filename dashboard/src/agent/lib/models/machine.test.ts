import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const docker = vi.hoisted(() => ({ info: { OperatingSystem: "Ubuntu 24.04.5 LTS", NCPU: 8 } as Record<string, unknown>, host: null as string | null }));
vi.mock("server-only", () => ({}));
vi.mock("../containers", () => ({ dockerInfo: async () => docker.info }));
vi.mock("node:dns/promises", () => ({ lookup: async () => { if (!docker.host) throw new Error("ENOTFOUND"); return { address: docker.host, family: 4 }; } }));
import { describeMachine, forgetMachine, lookAtMachine } from "./machine";

const root = await mkdtemp(path.join(tmpdir(), "machine-"));
const put = async (file: string, text: string) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), text); };
const GB = 1024 ** 3;

beforeEach(async () => {
  forgetMachine();
  vi.unstubAllEnvs();
  vi.stubEnv("SWITCHYARD_DATA_DIR", root);
  docker.info = { OperatingSystem: "Ubuntu 24.04.5 LTS", NCPU: 8 };
  docker.host = null;
  await rm(root, { recursive: true, force: true });
  await put("proc/meminfo", "MemTotal:       16777216 kB\nMemFree:          195216 kB\nMemAvailable:    8388608 kB\n");
});
afterAll(() => rm(root, { recursive: true, force: true }));

describe("what this computer has", () => {
  it("is read from the computer itself, also from inside a container", async () => {
    const machine = await lookAtMachine(root);
    expect(machine).toMatchObject({ total: 16 * GB, free: 8 * GB, inside: false, processors: 8, card: null });
    expect(machine.disk).toBeGreaterThan(0);
    expect(describeMachine(machine)).toBe("This computer has 16 GB of memory, and 8 GB of it are free for a brain. It has no graphics card that can help.");
  });

  it("isn't known on a Mac or on Windows, where Docker only sees its own small machine", async () => {
    docker.info = { OperatingSystem: "Docker Desktop", NCPU: 8 };
    expect(await lookAtMachine(root)).toMatchObject({ total: null, free: null, disk: null, inside: true, card: undefined });
    expect(describeMachine(await lookAtMachine(root))).toBe("How much memory this computer has can't be seen from here.");
    vi.stubEnv("SWITCHYARD_COMPUTER_MEMORY", String(32 * GB));
    expect(await lookAtMachine(root)).toMatchObject({ total: 32 * GB, free: null });
    expect(describeMachine(await lookAtMachine(root))).toBe("This computer has 32 GB of memory. How much of it is free can't be seen from here.");
  });

  it("finds out about other programs like Docker Desktop by looking for the computer around it", async () => {
    docker.host = "198.19.248.254";
    expect((await lookAtMachine(root)).inside).toBe(true);
    forgetMachine();
    // On Linux somebody may have given this name to Docker's own network.
    docker.host = "172.17.0.1";
    expect((await lookAtMachine(root)).inside).toBe(false);
  });

  it.each([null, "172.17.0.1"])("recognizes Colima even when the host lookup would give %s", async (host) => {
    docker.host = host;
    vi.stubEnv("SWITCHYARD_MODEL_HOST", "untrusted.example");
    expect((await lookAtMachine(root)).inside).toBe(false);
    forgetMachine();
    vi.stubEnv("SWITCHYARD_MODEL_HOST", "host.lima.internal");
    expect((await lookAtMachine(root)).inside).toBe(true);
  });

  it("knows an AMD card with memory of its own, and not the small ones inside of a processor", async () => {
    await put("sys/class/drm/card0/device/vendor", "0x1002\n");
    await put("sys/class/drm/card0/device/mem_info_vram_total", `${512 * 1024 ** 2}\n`);
    expect((await lookAtMachine(root)).card).toBeNull();
    forgetMachine();
    await put("sys/class/drm/card1/device/vendor", "0x1002\n");
    await put("sys/class/drm/card1/device/mem_info_vram_total", `${16 * GB}\n`);
    const machine = await lookAtMachine(root);
    expect(machine.card).toEqual({ kind: "amd", name: "AMD graphics card", memory: 16 * GB, usable: true });
    expect(describeMachine(machine)).toMatch(/Its AMD graphics card has 16 GB\.$/);
  });

  it("knows an NVIDIA card, and says when Docker can't use it yet", async () => {
    await put("proc/driver/nvidia/gpus/0000:01:00.0/information", "Model: \t\t NVIDIA GeForce RTX 3060\nIRQ:   \t\t 134\n");
    const machine = await lookAtMachine(root);
    expect(machine.card).toEqual({ kind: "nvidia", name: "NVIDIA GeForce RTX 3060", memory: null, usable: false });
    expect(describeMachine(machine)).toMatch(/NVIDIA GeForce RTX 3060.*can't be used yet.*NVIDIA Container Toolkit/);
    forgetMachine();
    docker.info = { ...docker.info, Runtimes: { nvidia: {} } };
    expect((await lookAtMachine(root)).card).toMatchObject({ usable: true });
  });
});
