/**
 * Runs the backup program (backup/backup.sh) in a container of its own. It is
 * made from the Dokploy that is on this computer, so nothing has to be
 * downloaded, and it goes on when Switchyard is started again.
 */
import "server-only";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import Docker from "dockerode";
import { boxState, followBox, startOnce, type Box } from "../containers";
import { dataDir } from "../core/data-dir";
import { notesTrouble } from "../core/db";
import { Refusal } from "../core/route";
import { DEFAULT_SETTINGS, getSettings } from "../core/settings";
import { takeSecret } from "../core/vault";
import { placeOf } from "./place";
import { listen, type Heard } from "./told";
import type { CopyReason } from "./types";
import { wakeFrozen } from "./wake";

const docker = new Docker({ socketPath: process.env.DOCKER_SOCKET ?? "/var/run/docker.sock" });
const NAME = "switchyard-backup";

const shipped = (name: string): Promise<string> => readFile(path.join(/*turbopackIgnore: true*/ process.cwd(), "backup", name), "utf8");

/** The one Dokploy runs from. If somebody took Dokploy away, a copy brings it back, and its image may still be here. */
async function dokployImage(): Promise<string> {
  const service = await docker.getService("dokploy").inspect().catch((error: { statusCode?: number }) => {
    if (error.statusCode === 404) return null;
    throw error;
  }) as { Spec?: { TaskTemplate?: { ContainerSpec?: { Image?: string } } } } | null;
  const image = service?.Spec?.TaskTemplate?.ContainerSpec?.Image
    ?? (await docker.listImages({ filters: { reference: ["dokploy/dokploy"] } })).sort((a, b) => b.Created - a.Created)[0]?.RepoTags?.[0];
  if (!image) throw new Refusal("Dokploy doesn't run on this computer, so there is nothing Switchyard could copy here.");
  return image;
}

/** What the owner chose, and the key for Dokploy. When Switchyard's own notes are what has to come back, the folder of the copies is known from beside them. */
async function settings(): Promise<{ folder: string; keep: number; key: string | null }> {
  const beside = path.join(/*turbopackIgnore: true*/ dataDir(), "copies-folder");
  if (notesTrouble()) return { ...DEFAULT_SETTINGS.backup, folder: await readFile(beside, "utf8").catch(() => ""), key: null };
  const { folder, keep } = getSettings("backup");
  await (folder ? writeFile(beside, folder, { mode: 0o600 }) : rm(beside, { force: true })).catch((error) => console.warn("[backup]", String(error)));
  return { folder, keep, key: takeSecret("dokploy.system") };
}

export interface Listening {
  /** Aborted: it is told to stop, wakes whoever is frozen, and removes what is half done. */
  signal?: AbortSignal;
  /** After every line. */
  told?: (heard: Heard) => void;
}
export interface Ended { heard: Heard; code: number }

/** What the program is told to do: its words are at the top of backup.sh. */
export async function runHelper(words: string[], { env, folder, ...listening }: Listening & { env?: Record<string, string>; folder?: string } = {}): Promise<Ended> {
  await start(words, env, folder);
  return followHelper(listening);
}

async function start(words: string[], env: Record<string, string> = {}, folder?: string): Promise<void> {
  const { key, keep, folder: usual } = await settings();
  const { source, shown, chosen } = await placeOf(folder ?? usual);
  const box: Box = {
    name: NAME, image: await dokployImage(), networks: ["none"], entrypoint: ["bash", "/opt/backup.sh"], command: words,
    // A folder the owner chose has a mark in it: without, its disk isn't there.
    env: { ...env, KEEP: String(keep), ...(chosen && words[0] !== "choose" ? { MARKED: "1" } : {}) },
    volumes: { "/var/run/docker.sock": "/var/run/docker.sock", "/etc/dokploy": "/etc/dokploy", ...(chosen ? {} : { [source]: "/backups" }) },
    folders: chosen ? [{ from: source, at: "/backups", write: true }] : [],
    // Files of other owners have to be read and put back as they were.
    capabilities: ["DAC_OVERRIDE", "CHOWN", "FOWNER"],
    init: true, memoryMb: 1024, stopSeconds: 60,
  };
  const files = await Promise.all([
    shipped("backup.sh").then((content) => ({ path: "/opt/backup.sh", content })),
    shipped("README.txt").then((content) => ({ path: "/opt/README.txt", content })),
  ]);
  try {
    await startOnce(box, [...files, ...(key ? [{ path: "/opt/key", content: key, mode: 0o400 }] : [])]);
  } catch (error) {
    if (chosen && /source path does not exist/.test(String(error))) throw new Refusal(`Switchyard can't find the folder ${shown}. Is its disk plugged in?`);
    throw error;
  }
}

async function follow({ signal, told }: Listening): Promise<Ended> {
  const { heard, line } = listen();
  const { code } = await followBox(NAME, (text, complaint) => {
    if (complaint) return console.warn("[backup]", text);
    line(text);
    told?.(heard);
  }, signal);
  return { heard, code };
}

/** Everything it says and said, also when it was started before Switchyard was. */
export async function followHelper(listening: Listening = {}): Promise<Ended> {
  const ended = await follow(listening);
  // If it was cut off, it couldn't wake anybody itself, nor finish what it had begun.
  if (ended.code === 0 || await wakeFrozen() !== "unfinished") return ended;
  await start(["list"]);
  const { heard } = await follow({});
  const { from, back } = ended.heard;
  const changed = ended.heard.changed || heard.changed;
  // With its files an app is back. Everything isn't: that also has to be started again.
  return { ...ended, heard: { ...ended.heard, changed, back: back ?? (changed && from?.apps.length ? from.apps : null), unfinished: heard.unfinished, copies: heard.copies, folder: heard.folder } };
}

export const helperRuns = async (): Promise<boolean> => (await boxState(NAME))?.running === true;

/** What a program was told that is there from before Switchyard was started. `reason`: why it makes a copy. `apps`: what it puts back from `copy`. */
export interface Before { command: string; copy?: string; apps?: string[]; reason?: CopyReason; startedAt: number }

/** It is at work, or done and nobody has heard what came of it. */
export async function helperFromBefore(): Promise<Before | null> {
  if (!(await boxState(NAME))) return null;
  const { Config, Created } = await docker.getContainer(NAME).inspect();
  const reason = Config.Env.find((line) => line.startsWith("REASON="))?.slice(7) as CopyReason | undefined;
  const [command = "", copy, ...apps] = Config.Cmd ?? [];
  return { command, copy, apps, reason, startedAt: Date.parse(Created) };
}
