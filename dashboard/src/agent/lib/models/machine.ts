/** What the owner's computer has for a model: memory, disk, a graphics card. What can't be seen is null, never a guess. */
import "server-only";
import { lookup } from "node:dns/promises";
import { readdir, readFile, statfs } from "node:fs/promises";
import path from "node:path";
import { dockerInfo } from "../containers";
import { dataDir } from "../core/data-dir";
import { modelComputer, usingColima } from "./address";
import { gigabytes } from "./catalog";

export interface Card {
  kind: "nvidia" | "amd";
  name: string;
  /** In bytes. Null: it shows only once the engine uses the card. */
  memory: number | null;
  /** Docker can hand it to a container. */
  usable: boolean;
}

export interface Machine {
  /** Bytes of memory. */
  total: number | null;
  free: number | null;
  /** Docker sits in a small machine inside of this computer (Mac, Windows). Engines are programs of the computer itself there. */
  inside: boolean;
  /** Bytes free where models are kept. */
  disk: number | null;
  processors: number;
  /** Null: none that can help. Undefined: it can't be seen. */
  card: Card | null | undefined;
}

/** The name under which a container finds the Mac or Windows computer it runs on. */
export const COMPUTER = modelComputer();
/** Less is a part of the processor that borrows from the normal memory. */
const LEAST_CARD = 4 * 1024 ** 3;
const KEEP_MS = 10 * 60_000;

type Lasting = Pick<Machine, "inside" | "processors" | "card">;
const g = globalThis as unknown as { __switchyardModelMachine?: { known: Promise<Lasting> | null; at: number; cardMemory: number | null; cardFailed: boolean } };
const shared = (g.__switchyardModelMachine ??= { known: null, at: 0, cardMemory: null, cardFailed: false });

export function forgetMachine(): void { Object.assign(shared, { known: null, cardMemory: null, cardFailed: false }); }
/** The engine has seen the card from inside. */
export function rememberCardMemory(bytes: number): void { shared.cardMemory = bytes; }
/** Docker couldn't hand it over after all. */
export function giveUpCard(): void { shared.cardFailed = true; }

const read = (file: string) => readFile(file, "utf8").then((text) => text.trim(), () => "");
const list = (folder: string) => readdir(folder).catch(() => [] as string[]);

async function findCard(root: string, info: Awaited<ReturnType<typeof dockerInfo>>): Promise<Card | null> {
  const nvidia = path.join(root, "proc/driver/nvidia/gpus");
  for (const gpu of await list(nvidia)) {
    const name = /^Model:\s*(.+)$/m.exec(await read(path.join(nvidia, gpu, "information")))?.[1] ?? "NVIDIA graphics card";
    return { kind: "nvidia", name, memory: null, usable: Boolean(info.Runtimes?.nvidia ?? info.DiscoveredDevices?.some(({ ID }) => ID.includes("nvidia"))) };
  }
  const drm = path.join(root, "sys/class/drm");
  let memory = 0;
  for (const card of (await list(drm)).filter((name) => /^card\d+$/.test(name))) {
    if (await read(path.join(drm, card, "device/vendor")) === "0x1002") memory = Math.max(memory, Number(await read(path.join(drm, card, "device/mem_info_vram_total"))) || 0);
  }
  return memory >= LEAST_CARD ? { kind: "amd", name: "AMD graphics card", memory, usable: true } : null;
}

async function lasting(root: string): Promise<Lasting> {
  const info = await dockerInfo();
  const desktop = usingColima() || /docker desktop|orbstack/i.test(info.OperatingSystem);
  const around = desktop ? null : await lookup(COMPUTER).then(({ address }) => address, () => null);
  const inside = desktop || (around !== null && !/^172\.(1[6-9]|2\d|3[01])\.|^127\./.test(around));
  return { inside, processors: info.NCPU || 1, card: inside ? undefined : await findCard(root, info) };
}

export async function lookAtMachine(root = "/"): Promise<Machine> {
  if (!shared.known || Date.now() - shared.at > KEEP_MS) {
    const known = lasting(root);
    Object.assign(shared, { known, at: Date.now() });
    known.catch(() => { if (shared.known === known) shared.known = null; });
  }
  const { inside, processors, card } = await shared.known!;
  if (inside) return { inside, processors, card, total: Number(process.env.SWITCHYARD_COMPUTER_MEMORY) || null, free: null, disk: null };
  const [memory, disk] = await Promise.all([
    read(path.join(root, "proc/meminfo")),
    // Models are kept by Docker, and so are our own files.
    statfs(dataDir()).then(({ bavail, bsize }) => bavail * bsize, () => null),
  ]);
  const bytes = (name: string) => { const found = new RegExp(`^${name}:\\s+(\\d+) kB`, "m").exec(memory); return found ? Number(found[1]) * 1024 : null; };
  return { inside, processors, card: card && { ...card, memory: card.memory ?? shared.cardMemory, usable: card.usable && !shared.cardFailed }, total: bytes("MemTotal"), free: bytes("MemAvailable"), disk };
}

/** For the owner, in one or two sentences. */
export function describeMachine({ total, free, inside, card }: Machine): string {
  if (total === null) return "How much memory this computer has can't be seen from here.";
  if (inside || free === null) return `This computer has ${gigabytes(total)} of memory. How much of it is free can't be seen from here.`;
  const cards = !card ? "It has no graphics card that can help."
    : !card.usable ? `Its ${card.name} can't be used yet: ${card.kind === "nvidia" ? "Docker needs a free add-on from NVIDIA for that, the NVIDIA Container Toolkit" : "Docker can't hand it over"}.`
    : card.memory ? `Its ${card.name} has ${gigabytes(card.memory)}.`
    : `It has a graphics card (${card.name}). What fits on it shows once the first model is here.`;
  return `This computer has ${gigabytes(total)} of memory, and ${gigabytes(free)} of it are free for a brain. ${cards}`;
}
