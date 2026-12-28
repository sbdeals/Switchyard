/**
 * What an app was made of each time it came as a folder, so that it can go back.
 * The way it was built and its port belong to a version, too, and stand in its name.
 */
import "server-only";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BuildType, Service } from "../dokploy";
import { shelf } from "../leftovers";

const KEPT = 4;

/** `port`: where it answers, if somebody knows. */
export interface Way { build?: BuildType; port?: number }
/** `worked`: also false while nobody knows it yet. */
interface Version extends Way { at: number; content: string; worked: boolean }

const nameOf = ({ at, content, build, port = 0, worked }: Version) => `${at}-${content}${build ? `-${build}-${port}` : ""}${worked ? "" : "-failed"}.zip`;
const fileOf = (appId: string, version: Version) => path.join(/*turbopackIgnore: true*/ shelf(appId), nameOf(version));
export const contentOf = (zip: Buffer): string => createHash("sha256").update(zip).digest("hex").slice(0, 16);

/** Newest first. The newest is what was put online last, whether it worked or not. */
export async function versionsOf(appId: string): Promise<Version[]> {
  const files = await readdir(/*turbopackIgnore: true*/ shelf(appId)).catch(() => []);
  return files.flatMap((file) => {
    const [, at, content, build, port, failed] = /^(\d+)-([0-9a-f]+)(?:-([a-z_]+)-(\d+))?(-failed)?\.zip$/.exec(file) ?? [];
    return at ? [{ at: Number(at), content, build: build as BuildType | undefined, port: Number(port) || undefined, worked: !failed }] : [];
  }).sort((a, b) => b.at - a.at);
}

/** The last four, and besides them always two that worked: an assistant can need many tries until the next one does. */
async function clearShelf(appId: string): Promise<void> {
  const versions = await versionsOf(appId), good = versions.filter(({ worked }) => worked);
  const stays = new Set([...versions.slice(0, KEPT), good[0], good.find(({ content }) => content !== good[0].content)]);
  for (const version of versions) if (!stays.has(version)) await rm(fileOf(appId, version), { force: true });
}

/** An app that can't go back is better than one that isn't put online. */
const quietly = (work: () => Promise<void>) => work().catch((error) => console.warn("[folder] this version isn't kept:", error instanceof Error ? error.message : error));

/** Building can take longer than the answer to this may. Until somebody knows better, it is one that doesn't work. */
export const keepVersion = (appId: string, zip: Buffer, way: Way): Promise<void> => quietly(async () => {
  await mkdir(shelf(appId), { recursive: true, mode: 0o700 });
  await writeFile(fileOf(appId, { at: Date.now(), content: contentOf(zip), ...way, worked: false }), zip, { mode: 0o600 });
  await clearShelf(appId);
});

/** The app works with what was put online last. Sometimes that only needed a setting. */
export const noteThatItWorks = (service: Service): Promise<void> => quietly(async () => {
  const [newest] = await versionsOf(service.id);
  if (!newest) return;
  const known: Version = { ...newest, worked: true, port: service.kind === "application" ? service.suggestedDomainPort : undefined };
  if (nameOf(known) === nameOf(newest)) return;
  await rename(fileOf(service.id, newest), fileOf(service.id, known));
  await clearShelf(service.id);
});

/**
 * Where the version that was put online last answers, if the app's address still leads to the port of one before: it may
 * have failed, and an address only moves to a version that is there. Whoever changes the address by hand knows it better.
 */
export async function portToCome(service: Service): Promise<number | undefined> {
  if (service.kind !== "application") return undefined;
  const [newest, ...earlier] = await versionsOf(service.id);
  return newest && !newest.worked && earlier.some(({ port }) => port === service.suggestedDomainPort) ? newest.port : undefined;
}

/** The last one that worked and is another one than now. */
export async function versionBefore(appId: string): Promise<{ at: number; way: Way; read(): Promise<Buffer> } | null> {
  const [now, ...earlier] = await versionsOf(appId);
  const before = earlier.find(({ worked, content }) => worked && content !== now.content);
  return before ? { at: before.at, way: { build: before.build, port: before.port }, read: () => readFile(fileOf(appId, before)) } : null;
}
