/** What this computer has room for, and what is already on it. */
import "server-only";
import { statfs } from "node:fs/promises";
import { freemem } from "node:os";
import Docker from "dockerode";
import { hasImage } from "../containers";
import { KITS, PARTS, type KitId, type PartId } from "./catalogue";
import type { Room } from "./types";

const docker = new Docker({ socketPath: process.env.DOCKER_SOCKET ?? "/var/run/docker.sock" });
const orNull = (error: unknown) => { if ((error as { statusCode?: number } | null)?.statusCode === 404) return null; throw error; };

const g = globalThis as unknown as { __switchyardKitDesktop?: Promise<boolean | null> };

/**
 * Whether Docker runs in a machine of its own, as it does on a Mac or Windows
 * computer. Lamps and televisions at home can't reach anything in there. Null:
 * Docker didn't say.
 */
export const isDesktop = (): Promise<boolean | null> => (g.__switchyardKitDesktop ??= docker.info().then(
  ({ OperatingSystem = "" }: { OperatingSystem?: string }) => /docker desktop|orbstack/i.test(OperatingSystem),
  () => { g.__switchyardKitDesktop = undefined; return null; },
));

/** For the parts that are to be set up here. */
export async function roomFor(kit: KitId, parts: readonly PartId[] = KITS[kit].parts): Promise<Room> {
  const [desktop, disk, needs] = await Promise.all([
    isDesktop(), statfs("/").then(({ bavail, bsize }) => bavail * bsize, () => null),
    Promise.all(parts.map(async (part) => {
      const { images, diskGb, memoryMb } = PARTS[part];
      const there = await Promise.all(images.map(({ image }) => hasImage(image).catch(() => false)));
      return [part, { disk: there.every(Boolean) ? 0 : Math.round(diskGb * 1024 ** 3), memory: memoryMb * 1024 ** 2 }] as const;
    })),
  ]);
  return { needs: Object.fromEntries(needs), free: { disk, memory: freemem() }, possible: !(kit === "home" && desktop) };
}

/** An earlier app left its data behind. */
export const hasData = async (part: PartId): Promise<boolean> => (await docker.getVolume(PARTS[part].volumes[0]).inspect().catch(orNull)) !== null;

/** The networks that this container is on, its own one first: that one is there from the start. */
export async function networksOf(container: string): Promise<string[]> {
  const info = await docker.getContainer(container).inspect().catch(orNull);
  return Object.keys(info?.NetworkSettings.Networks ?? {}).sort((a, b) => Number(b.endsWith("_default")) - Number(a.endsWith("_default")));
}
