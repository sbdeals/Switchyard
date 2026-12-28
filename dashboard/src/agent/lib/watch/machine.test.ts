import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const docker = vi.hoisted(() => ({
  containers: [] as { Id: string; Env?: string[]; DeviceRequests?: { Capabilities: string[][] }[]; answer?: string }[],
  listed: 0, inspected: 0, asked: [] as string[], info: { OperatingSystem: "Ubuntu 24.04 LTS", DockerRootDir: "/nowhere" },
}));
/** Folders on pretend disks of 100 GB, with what is free there. */
const disks = vi.hoisted(() => ({ free: {} as Record<string, number> }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return { ...real, statfs: async (folder: string) => (folder in disks.free ? { blocks: 100, bfree: disks.free[folder], bavail: disks.free[folder], bsize: 1e9 } : real.statfs(folder)) };
});
vi.mock("./docker", () => ({
  within: <T>(work: Promise<T>) => work,
  docker: {
    info: async () => docker.info,
    listContainers: async () => {
      docker.listed++;
      return docker.containers.map(({ Id }) => ({ Id }));
    },
    getContainer: (id: string) => ({
      inspect: async () => {
        docker.inspected++;
        const { Env = [], DeviceRequests = null } = docker.containers.find(({ Id }) => Id === id)!;
        return { Config: { Env }, HostConfig: { DeviceRequests } };
      },
    }),
  },
}));
vi.mock("../docker", () => ({
  execIn: async (id: string) => {
    docker.asked.push(id);
    const answer = docker.containers.find(({ Id }) => Id === id)?.answer;
    if (!docker.containers.some(({ Id }) => Id === id)) throw new Error(`(HTTP code 404) no such container - No such container: ${id} `);
    if (answer === undefined) throw new Error('nvidia-smi failed: OCI runtime exec failed: exec: "nvidia-smi": executable file not found in $PATH');
    if (answer === "busy") throw new Error("The operation was aborted due to timeout");
    return answer;
  },
}));

import { forgetMachine, kernelStops, readDisk, readMachine } from "./machine";

let root: string;
const roots = () => ({ proc: path.join(root, "proc"), sys: path.join(root, "sys"), disks: [root] });
const put = (file: string, text: string) => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
};
const stat = (busy: number, idle: number) => put("proc/stat", `cpu  ${busy} 0 0 ${idle} 0 0 0 0 0 0\ncpu0 1 0 0 1 0 0 0 0 0 0\ncpu1 1 0 0 1 0 0 0 0 0 0\nintr 5\n`);

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "machine-"));
  forgetMachine();
  Object.assign(docker, { containers: [], listed: 0, inspected: 0, asked: [], info: { OperatingSystem: "Ubuntu 24.04 LTS", DockerRootDir: "/nowhere" } });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  disks.free = {};
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("this computer", () => {
  it("can still sample cards when model discovery loaded first", async () => {
    await import("../models/machine");
    docker.containers = [{ Id: "app", Env: ["NVIDIA_VISIBLE_DEVICES=all"] }];
    await readMachine(roots());
    expect(docker.asked).toEqual(["app"]);
  });

  it("says how busy the processor was since the last look, over all cores", async () => {
    stat(1000, 9000);
    await readMachine(roots());
    stat(1250, 9750);
    expect((await readMachine(roots())).cpu).toEqual({ used: 0.25, cores: 2 });
  });

  it("counts memory as used only if nothing else could have it", async () => {
    put("proc/meminfo", "MemTotal:       16000000 kB\nMemFree:          200000 kB\nMemAvailable:   12000000 kB\n");
    put("proc/uptime", "8064.37 6016.34\n");
    expect(await readMachine(roots())).toMatchObject({ memory: { used: 4_096_000_000, total: 16_384_000_000 }, uptime: 8064 });
  });

  it("knows how often the system had to stop a program for want of memory", async () => {
    expect(await kernelStops(path.join(root, "proc"))).toBeNull();
    put("proc/vmstat", "pgfault 12\noom_kill 3\noom_kill_disable 9\n");
    expect(await kernelStops(path.join(root, "proc"))).toBe(3);
  });

  it("says null for everything it can't measure, instead of a zero", async () => {
    expect(await readMachine({ ...roots(), disks: ["/not/there"] })).toEqual({ cpu: null, memory: null, disk: null, gpu: null, temperature: null, uptime: null });
  });

  it("looks at the disk that Docker's data is on, and leaves out what only the system may use", async () => {
    const { disk } = await readMachine(roots());
    expect(disk!.total).toBeGreaterThan(disk!.used);
    expect(disk!.used).toBeGreaterThan(0);
  });

  it("knows the disk that Docker's data is on for itself, from inside a container by the data folder", async () => {
    vi.stubEnv("SWITCHYARD_DATA_DIR", "/data");
    disks.free = { "/data": 5, "/var/lib/docker": 40 };
    expect(await readDisk()).toEqual({ used: 95e9, total: 100e9 });
    forgetMachine();
    docker.info.DockerRootDir = "/var/lib/docker";
    expect(await readDisk()).toEqual({ used: 60e9, total: 100e9 });
  });

  it("says when these numbers are only about Docker's share of a Mac or Windows computer", async () => {
    docker.info.OperatingSystem = "Docker Desktop";
    expect(await readMachine(roots())).toMatchObject({ within: "Docker Desktop" });
  });
});

describe("the temperature", () => {
  it("is the processor's, not that of a sensor nobody connected", async () => {
    put("sys/class/hwmon/hwmon0/name", "nct6775\n");
    put("sys/class/hwmon/hwmon0/temp3_input", "127000\n");
    put("sys/class/hwmon/hwmon1/name", "k10temp\n");
    put("sys/class/hwmon/hwmon1/temp1_input", "61500\n");
    put("sys/class/hwmon/hwmon1/temp3_input", "58250\n");
    expect((await readMachine(roots())).temperature).toBe(62);
  });

  it("comes from the board where the processor has no sensor of its own, as on a Raspberry Pi", async () => {
    put("sys/class/thermal/thermal_zone0/type", "cpu-thermal\n");
    put("sys/class/thermal/thermal_zone0/temp", "48686\n");
    put("sys/class/thermal/thermal_zone1/type", "iwlwifi_1\n");
    put("sys/class/thermal/thermal_zone1/temp", "71000\n");
    expect((await readMachine(roots())).temperature).toBe(49);
  });
});

describe("the graphics card", () => {
  it("is asked in a container that has it, and that container is looked for only once", async () => {
    docker.containers = [
      { Id: "web" },
      { Id: "models", DeviceRequests: [{ Capabilities: [["gpu"]] }], answer: "NVIDIA GeForce RTX 4070, 35, 6144, 12282, 58\n" },
    ];
    const gpu = { name: "NVIDIA GeForce RTX 4070", used: 0.35, memoryUsed: 6144 * 1024 ** 2, memoryTotal: 12282 * 1024 ** 2, temperature: 58 };
    expect((await readMachine(roots())).gpu).toEqual(gpu);
    expect((await readMachine(roots())).gpu).toEqual(gpu);
    expect(docker.inspected).toBe(2);
  });

  it("leaves open what the card doesn't tell", async () => {
    docker.containers = [{ Id: "models", Env: ["NVIDIA_VISIBLE_DEVICES=all"], answer: "Quadro K620, [N/A], 100, 2000, [Not Supported]\n" }];
    expect((await readMachine(roots())).gpu).toMatchObject({ name: "Quadro K620", used: null, temperature: null });
  });

  it("asks the next container if one only says that it would like a card", async () => {
    docker.containers = [
      { Id: "films", Env: ["NVIDIA_VISIBLE_DEVICES=all"] },
      { Id: "models", DeviceRequests: [{ Capabilities: [["gpu"]] }], answer: "busy" },
    ];
    expect((await readMachine(roots())).gpu).toBeNull();
    // What has no such program won't have it in ten seconds either. What was only slow is asked again.
    docker.containers[1].answer = "NVIDIA GeForce RTX 4070, 35, 6144, 12282, 58";
    expect((await readMachine(roots())).gpu).toMatchObject({ name: "NVIDIA GeForce RTX 4070", used: 0.35 });
    expect(docker.asked).toEqual(["films", "models", "models"]);
  });

  it("Docker is asked for its containers once a minute, and at once when the one with the card has gone", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const later = (seconds: number) => { vi.setSystemTime(Date.now() + seconds * 1000); return readMachine(roots()); };
    docker.containers = [{ Id: "web" }];
    expect((await later(0)).gpu).toBeNull();
    docker.containers.push({ Id: "models", DeviceRequests: [{ Capabilities: [["gpu"]] }], answer: "NVIDIA GeForce RTX 4070, 35, 6144, 12282, 58" });
    for (const seconds of [10, 20, 20]) expect((await later(seconds)).gpu).toBeNull();
    expect(docker.listed).toBe(1);
    expect((await later(10)).gpu).toMatchObject({ used: 0.35 });
    expect((await later(10)).gpu).toMatchObject({ used: 0.35 });
    expect(docker.listed).toBe(2);
    // It was started anew, and is another container now.
    docker.containers[1] = { ...docker.containers[1], Id: "models-again" };
    expect((await later(10)).gpu).toBeNull();
    expect((await later(10)).gpu).toMatchObject({ used: 0.35 });
    expect(docker.listed).toBe(3);
  });

  it("has at least a name when no running container can use it", async () => {
    put(`proc/driver/nvidia/gpus/${process.platform === "win32" ? "0000-01-00.0" : "0000:01:00.0"}/information`, "Model: \t\t NVIDIA GeForce RTX 3090\nIRQ:   \t\t 45\n");
    docker.containers = [{ Id: "broken", Env: ["NVIDIA_VISIBLE_DEVICES=all"] }];
    expect((await readMachine(roots())).gpu).toEqual({ name: "NVIDIA GeForce RTX 3090", used: null, memoryUsed: null, memoryTotal: null, temperature: null });
  });

  it("from AMD speaks through the system, the big one before the one inside the processor", async () => {
    const card = (n: number, busy: string, total: number) => {
      put(`sys/class/drm/card${n}/device/gpu_busy_percent`, busy);
      put(`sys/class/drm/card${n}/device/mem_info_vram_used`, "1073741824\n");
      put(`sys/class/drm/card${n}/device/mem_info_vram_total`, `${total}\n`);
      put(`sys/class/drm/card${n}/device/hwmon/hwmon${n}/temp1_input`, "55000\n");
    };
    card(0, "3\n", 536870912);
    card(1, "80\n", 17163091968);
    put("sys/class/drm/card1-HDMI-A-1/status", "connected\n");
    expect((await readMachine(roots())).gpu).toEqual({ name: "AMD graphics card", used: 0.8, memoryUsed: 1073741824, memoryTotal: 17163091968, temperature: 55 });
  });
});
