/**
 * How this computer is doing. /proc and /sys show the numbers of the whole
 * computer also inside a container, whatever limits that container has.
 * What can't be measured is null, never zero.
 */
import "server-only";
import { readdir, readFile, statfs } from "node:fs/promises";
import path from "node:path";
import { dataDir } from "../core/data-dir";
import { execIn } from "../docker";
import type { MachineStatus } from "../watch-types";
import { docker, within } from "./docker";

interface Roots { proc: string; sys: string; disks: string[] }
type Gpu = NonNullable<MachineStatus["gpu"]>;

interface Memory {
  cpu?: { busy: number; all: number };
  /** What Docker says about its home; it doesn't change while it runs. */
  home?: { root: string; within?: string };
  /** Whether a container can use an NVIDIA card. */
  cards: Map<string, boolean>;
  /** When to look for new containers. */
  lookAt: number;
}
const g = globalThis as unknown as { __switchyardMachine?: Memory };
const memory = (): Memory => (g.__switchyardMachine ??= { cards: new Map(), lookAt: 0 });

/** For tests. */
export function forgetMachine(): void {
  g.__switchyardMachine = undefined;
}

const text = (file: string) => readFile(file, "utf8").catch(() => "");
const names = (folder: string) => readdir(folder).catch(() => [] as string[]);
const number = async (file: string): Promise<number | null> => {
  const value = (await text(file)).trim();
  return /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : null;
};

async function cpu({ proc }: Roots): Promise<MachineStatus["cpu"]> {
  const stat = await text(path.join(proc, "stat"));
  // user nice system idle iowait irq softirq steal; what follows is counted in "user" already.
  const times = /^cpu +(.+)$/m.exec(stat)?.[1].split(/\s+/).slice(0, 8).map(Number);
  if (!times || times.length < 5) return null;
  const all = times.reduce((sum, time) => sum + time, 0);
  const now = { all, busy: all - times[3] - times[4] };
  const before = memory().cpu;
  memory().cpu = now;
  if (!before || now.all <= before.all) return null;
  const used = (now.busy - before.busy) / (now.all - before.all);
  return { used: Math.min(1, Math.max(0, used)), cores: stat.match(/^cpu\d+ /gm)?.length ?? 1 };
}

async function memoryUse({ proc }: Roots): Promise<MachineStatus["memory"]> {
  const info = await text(path.join(proc, "meminfo"));
  const bytes = (name: string) => Number(new RegExp(`^${name}: +(\\d+) kB`, "m").exec(info)?.[1]) * 1024;
  const total = bytes("MemTotal");
  const free = bytes("MemAvailable");
  return total && !Number.isNaN(free) ? { used: total - free, total } : null;
}

/** The fullest of the disks that matter. "Total" is what can be used, without the reserve of the system. */
async function disk({ disks }: Pick<Roots, "disks">): Promise<MachineStatus["disk"]> {
  const found = await Promise.all(disks.map(async (folder) => {
    const { blocks, bfree, bavail, bsize } = await statfs(folder);
    const used = (blocks - bfree) * bsize;
    return { used, total: used + bavail * bsize };
  }).map((one) => one.catch(() => null)));
  return found.filter((one) => one !== null && one.total > 0).sort((a, b) => b!.used / b!.total - a!.used / a!.total)[0] ?? null;
}

/** Sensors that nobody connected report nonsense, so only those of the processor count. */
const PROCESSOR = /^(coretemp|k10temp|zenpower|cpu[-_]?thermal|soc[-_]?thermal|x86_pkg_temp)/i;

async function temperature({ sys }: Roots): Promise<number | null> {
  const read = async (folder: string, name: string, values: (files: string[]) => string[]) => {
    const found: number[] = [];
    for (const one of await names(path.join(sys, "class", folder))) {
      const at = path.join(sys, "class", folder, one);
      if (!PROCESSOR.test((await text(path.join(at, name))).trim())) continue;
      for (const file of values(await names(at))) {
        const value = await number(path.join(at, file));
        if (value !== null && value > 0 && value < 125_000) found.push(value / 1000);
      }
    }
    return found;
  };
  const chips = await read("hwmon", "name", (files) => files.filter((file) => /^temp\d+_input$/.test(file)));
  const all = chips.length ? chips : await read("thermal", "type", () => ["temp"]);
  return all.length ? Math.round(Math.max(...all)) : null;
}

/** "[N/A]" is an answer, too. */
const told = (value: string | undefined): number | null => (value && /^\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : null);
const MIB = 1024 ** 2;

/** The list of all containers costs Docker more than anything else that is asked here, and most computers have no such card. */
const LOOK_EVERY_MS = 60_000;

/** Only a container that was given the card can ask it. */
async function containersWithCard(): Promise<string[]> {
  const known = memory();
  const { cards } = known;
  if (Date.now() >= known.lookAt) {
    const running = (await within(docker.listContainers())).map(({ Id }) => Id);
    for (const id of cards.keys()) if (!running.includes(id)) cards.delete(id);
    for (const id of running) {
      if (cards.has(id)) continue;
      const { HostConfig, Config } = await within(docker.getContainer(id).inspect());
      const asked = (HostConfig.DeviceRequests as { Capabilities?: string[][] }[] | null)?.some(({ Capabilities }) => Capabilities?.flat().includes("gpu"));
      cards.set(id, Boolean(asked) || Config.Env?.some((entry) => /^NVIDIA_VISIBLE_DEVICES=(?!void$|none$|$)/.test(entry)) === true);
    }
    known.lookAt = Date.now() + LOOK_EVERY_MS;
  }
  return [...cards.keys()].filter((id) => cards.get(id));
}

/** Many a program says that it would like a card, whether there is one or not. */
async function askCard(): Promise<string> {
  for (const id of await containersWithCard().catch(() => [])) {
    try {
      return await execIn(id, ["nvidia-smi", "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu", "--format=csv,noheader,nounits"]);
    } catch (error) {
      if (/not found/i.test(String(error))) memory().cards.set(id, false);
      // Perhaps it was started anew, and is another container now.
      else memory().lookAt = 0;
    }
  }
  return "";
}

async function nvidia({ proc }: Roots): Promise<Gpu | null> {
  const cards = (await askCard()).split("\n").filter((line) => line.includes(",")).map((line) => {
    const [name, used, memoryUsed, memoryTotal, heat] = line.split(",").map((part) => part.trim());
    const [busy, inUse, total] = [told(used), told(memoryUsed), told(memoryTotal)];
    return { name, used: busy === null ? null : busy / 100, memoryUsed: inUse && inUse * MIB, memoryTotal: total && total * MIB, temperature: told(heat) };
  });
  const biggest = cards.sort((a, b) => (b.memoryTotal ?? 0) - (a.memoryTotal ?? 0))[0];
  if (biggest) return biggest;
  // Nobody can ask it, but the system knows what it is.
  for (const card of await names(path.join(proc, "driver/nvidia/gpus"))) {
    const name = /^Model:\s*(.+)$/m.exec(await text(path.join(proc, "driver/nvidia/gpus", card, "information")))?.[1].trim();
    if (name) return { name, used: null, memoryUsed: null, memoryTotal: null, temperature: null };
  }
  return null;
}

async function amd({ sys }: Roots): Promise<Gpu | null> {
  const cards: Gpu[] = [];
  for (const card of (await names(path.join(sys, "class/drm"))).filter((name) => /^card\d+$/.test(name))) {
    const at = path.join(sys, "class/drm", card, "device");
    const [busy, memoryUsed, memoryTotal] = await Promise.all(["gpu_busy_percent", "mem_info_vram_used", "mem_info_vram_total"].map((file) => number(path.join(at, file))));
    if (busy === null && memoryTotal === null) continue;
    const [chip] = await names(path.join(at, "hwmon"));
    const heat = chip ? await number(path.join(at, "hwmon", chip, "temp1_input")) : null;
    cards.push({
      name: (await text(path.join(at, "product_name"))).trim() || "AMD graphics card",
      used: busy === null ? null : busy / 100, memoryUsed, memoryTotal, temperature: heat === null ? null : Math.round(heat / 1000),
    });
  }
  return cards.sort((a, b) => (b.memoryTotal ?? 0) - (a.memoryTotal ?? 0))[0] ?? null;
}

/** On a Mac or Windows computer Docker lives in a machine of its own, and that is all one can see from here. */
async function home(): Promise<{ root: string; within?: string }> {
  const known = memory().home;
  if (known) return known;
  const info = await within(docker.info()) as { OperatingSystem?: string; DockerRootDir?: string };
  const [inside] = /Docker Desktop|OrbStack|Rancher Desktop/i.exec(info.OperatingSystem ?? "") ?? [];
  return (memory().home = { root: info.DockerRootDir ?? "", ...(inside && { within: inside }) });
}

/** Only the disk that Docker keeps its things on. Costs nothing, so it can be asked every second. */
export async function readDisk(): Promise<MachineStatus["disk"]> {
  const { root } = await home().catch(() => ({ root: "" }));
  return await disk({ disks: [root].filter(Boolean) }) ?? disk({ disks: [dataDir()] });
}

export async function readMachine(roots?: Roots): Promise<MachineStatus> {
  const docks = await home().catch(() => ({ root: "", within: undefined }));
  // The data folder is on Docker's disk, except when Switchyard runs from source.
  const from = roots ?? { proc: "/proc", sys: "/sys", disks: [dataDir(), docks.root].filter(Boolean) };
  const [processor, used, space, heat, card, up] = await Promise.all([
    cpu(from), memoryUse(from), disk(from), temperature(from), nvidia(from).then((found) => found ?? amd(from)), text(path.join(from.proc, "uptime")),
  ]);
  const uptime = Math.floor(parseFloat(up));
  return {
    cpu: processor, memory: used, disk: space, gpu: card, temperature: heat, uptime: Number.isNaN(uptime) ? null : uptime,
    ...(docks.within && { within: docks.within }),
  };
}

/** How often the system had to stop a program because no memory was left, since it was switched on. Also counts apps that only reached their own limit. */
export async function kernelStops(proc = "/proc"): Promise<number | null> {
  const count = /^oom_kill (\d+)$/m.exec(await text(path.join(proc, "vmstat")))?.[1];
  return count === undefined ? null : Number(count);
}
