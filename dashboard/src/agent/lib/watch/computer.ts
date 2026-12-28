/** What can be wrong with this computer itself: no room on the disk, or not enough memory for everything that runs. */
import "server-only";
import { bytes, memorySize } from "../../components/shell/words";
import type { Work } from "../assistant/programs";
import { atWork, inWorkspace, nameOf, stopRunaway } from "../assistant/runaway";
import { moment } from "../backup/words";
import { listActivity, recordActivity } from "../core/activity";
import { SYSTEM } from "../core/actor";
import { getSettings } from "../core/settings";
import { toSample } from "../docker";
import { appOf, trueLabels } from "../labels";
import { appCalled } from "./apps";
import { docker, within } from "./docker";
import { evidence } from "./evidence";
import { closeIncident, ignoreIncident, notOver, openIncident } from "./incidents";
import { kernelStops, readDisk } from "./machine";
import { watch } from "./memory";

const MINUTE = 60_000;
/** A tenth of the disk, but at least 5 GB. Whoever keeps films on a big one still has room for many with 50. */
const SHORT = { share: 0.1, least: 5e9, most: 50e9 };
/** A little more than that, or the incident would come and go. */
const ENOUGH = { share: 0.12, least: 6e9, most: 60e9 };
const roomFor = ({ share, least, most }: typeof SHORT, total: number) => Math.max(least, Math.min(most, total * share));
/** Whatever fills the disk from the assistant's computer is stopped this much before it is short: a fast disk takes 2 GB in a second. */
const AHEAD = 5e9;
/** So much of what is left may one thing there take. */
const MOST = 1 / 4;
/** Whoever has part in it wrote at least so much of what the disk has lost since the last look. */
const PART = 1 / 20;
const A_DAY = 24 * 60;
/** After the system had to stop something, this long without another time is a good sign. */
const QUIET_MS = 30 * MINUTE;

const list = (words: string[]) => new Intl.ListFormat("en-GB").format(words);
const isOpen = (which: string) => notOver().find(({ fingerprint }) => fingerprint === which);
/** What Switchyard itself has running and needs much memory, in the words of its pages. */
const OURS: Record<string, string> = {
  "switchyard-models": "the brain on this computer", "switchyard-voice": "the voice", "switchyard-assistant": "the assistant",
};
/** Parts of it that nobody knows by name, and those of Dokploy underneath. */
const INSIDE = /^(dokploy(-(postgres|redis|traefik|monitoring))?|switchyard(-(metrics|door|folders|models-download|backup.*))?)$/;
const ITSELF = "Switchyard itself";
/** The app that a container belongs to, or its own name. */
function ownerOf(labels: Record<string, string>, names: string[]): { name: string; app: string | null } {
  const place = appOf(trueLabels({ Names: names, Labels: labels }));
  const service = appCalled(place?.app)?.service;
  if (service) return { name: `“${service.name}”`, app: service.id };
  const name = place?.app ?? names[0]?.replace("/", "");
  return { name: OURS[name] ?? (INSIDE.test(name) ? ITSELF : `“${name}”`), app: null };
}

/** `app`: its id, or null for a program that isn't one of the owner's apps. Left out: it is about none in particular. */
export interface Share { what: string; size: number; note?: string; app?: string | null }
interface DiskUse {
  LayersSize: number;
  Images: { Size: number; SharedSize: number; Containers: number }[];
  BuildCache: { Size: number; Shared: boolean; InUse: boolean }[];
  Volumes: { Name: string; UsageData?: { Size: number } }[];
  Containers: { Names: string[]; Labels: Record<string, string>; Mounts: { Type: string; Name?: string }[] }[];
}

const g = globalThis as unknown as { __switchyardRoom?: Promise<DiskUse> };

/** Docker goes through everything that was ever saved, which can take minutes. So all who ask wait for the same round. */
function diskUse(): Promise<DiskUse> {
  if (g.__switchyardRoom) return g.__switchyardRoom;
  const round = g.__switchyardRoom = docker.df() as Promise<DiskUse>;
  const forget = () => { g.__switchyardRoom = undefined; };
  round.then(() => setTimeout(forget, 4 * MINUTE).unref(), forget);
  return round;
}

const REST = "the rest of this computer";

/** The biggest first. Fails when it isn't known after `patience`. */
export async function whatTakesRoom(used: number, patience = 90_000): Promise<Share[]> {
  const use = await within(diskUse(), patience);
  const unused = use.Images.filter(({ Containers }) => Containers === 0).reduce((sum, { Size, SharedSize }) => sum + Size - Math.max(0, SharedSize), 0);
  const data = new Map<string, Share>();
  for (const { Name, UsageData } of use.Volumes) {
    const user = use.Containers.find(({ Mounts }) => Mounts.some((mount) => mount.Type === "volume" && mount.Name === Name));
    const owner = user && ownerOf(user.Labels, user.Names);
    const what = owner ? `saved data of ${owner.name}` : "saved data that no app uses";
    const size = (data.get(what)?.size ?? 0) + Math.max(0, UsageData?.Size ?? 0);
    data.set(what, { what, size, ...(owner ? { app: owner.app } : { note: "may be all that is left of a deleted app, so ask before removing it" }) });
  }
  const shares: Share[] = [
    { what: "the programs of your apps", size: use.LayersSize - unused },
    { what: "programs that no app uses anymore", size: unused, note: "can be removed, and are fetched again when an app needs them" },
    { what: "leftovers from building apps", size: use.BuildCache.reduce((sum, { Size, Shared }) => sum + (Shared ? 0 : Size), 0), note: "can be removed, the next build only takes longer" },
    ...data.values(),
  ];
  const rest = used - shares.reduce((sum, { size }) => sum + size, 0);
  // More than fits: then Docker keeps its things on another disk than the one that is fullest.
  if (rest < -used / 10) return [];
  shares.push({ what: `${REST}, such as the system, your own files and the logs of the apps`, size: rest });
  return shares.filter(({ size }) => size >= 1e6).sort((a, b) => b.size - a.size);
}

export async function judgeDisk(): Promise<void> {
  const w = watch();
  const { disk } = w.machine;
  if (!disk) return;
  const free = disk.total - disk.used;
  const first = isOpen("disk");
  if (free >= roomFor(first ? ENOUGH : SHORT, disk.total)) {
    w.short = undefined;
    closeIncident("disk:last");
    return closeIncident("disk", "There is room on the disk again");
  }
  // Whoever said "I know" hears of it once more, when hardly anything is left.
  const last = !!first?.ignored && free < roomFor(SHORT, disk.total) / 5;
  const known = last ? isOpen("disk:last") : first;
  w.short ??= { since: Date.now() };
  // Building an app can need a lot of room for a moment.
  if (!known && Date.now() - w.short.since < MINUTE) return;
  const { told } = w.short;
  if (known && told && (Date.now() - told.at < 5 * MINUTE || (told.complete && Math.abs(free - told.free) < told.free / 5))) return;
  const shares = await whatTakesRoom(disk.used).catch(() => null);
  w.short.told = { at: Date.now(), free, complete: shares !== null };
  const biggest = (shares ?? []).slice(0, 3).map(({ what, size }) => `${what.startsWith(REST) ? REST : what} (${bytes(size)})`);
  await openIncident({
    kind: "disk", ...(last ? { fingerprint: "disk:last", title: "There is hardly any room left on the disk" } : { fingerprint: "disk", title: "The disk is almost full" }),
    detail: `${bytes(free)} of ${bytes(disk.total)} are free. When nothing is left, apps stop working and can't save anything.${biggest.length ? ` The most is taken by ${list(biggest)}.` : ""}`,
    evidence: evidence({
      facts: shares?.length
        ? ["What takes the room:", ...shares.map(({ what, size, note }) => `${what[0].toUpperCase()}${what.slice(1)}: ${bytes(size)}${note ? ` (${note})` : ""}`)]
        : ["It isn't known yet what takes the room."],
    }),
  });
}

/**
 * Docker's disk has no walls inside, so a program without an end in the
 * assistant's computer could take the room of all apps. What it has written is
 * compared with what the disk has lost since it began: whoever writes the same
 * file again and again takes nothing. And it has to go on while somebody looks:
 * a quiet one isn't blamed for what an app takes.
 */
export async function guardDisk(): Promise<void> {
  const disk = getSettings("assistant").on ? await readDisk() : null;
  if (!disk) return;
  const w = watch();
  const free = disk.total - disk.used;
  const now = Math.floor(Date.now() / MINUTE);
  const latest = w.free.at(-1);
  if (latest?.minute === now) latest.bytes = Math.max(latest.bytes, free);
  else w.free = [...w.free.slice(1 - A_DAY), { minute: now, bytes: free }];
  const lostSince = (at: number) => Math.max(free, ...w.free.filter(({ minute }) => minute >= Math.floor(at / MINUTE) - 1).map(({ bytes }) => bytes)) - free;
  if (free >= roomFor(SHORT, disk.total) + AHEAD || lostSince(0) < free * MOST) {
    w.writers = undefined;
    return;
  }
  // Asking takes a program in there. Without less room there is nothing new to hear.
  const before = w.writers;
  if (before && (before.free = Math.max(before.free, free)) - free < free / 40) return;
  const all = await atWork();
  w.writers = { free, written: new Map(all.map((work) => [keyOf(work), work.written])) };
  if (!before) return;
  await Promise.all(all.map(async (work) => {
    const taken = Math.min(work.written, lostSince(work.since));
    const lately = work.written - (before.written.get(keyOf(work)) ?? 0);
    if (taken >= free * MOST && lately >= (before.free - free) * PART) await stopFilling(work, taken, free);
  }));
}

const keyOf = ({ kind, id }: Work) => `${kind}:${id}`;

async function stopFilling(work: Work, taken: number, free: number): Promise<void> {
  const { kind, program, folder, file } = work;
  const { name } = getSettings("assistant");
  const who = nameOf(work);
  const what = who ?? `something in ${name}'s computer`;
  const title = `${what[0].toUpperCase()}${what.slice(1)} was about to fill the disk`;
  const why = `${who ? "It" : `“${program}”${kind === "terminal" ? " in a terminal" : ""}`} had taken ${bytes(taken)}, and only ${bytes(free)} were still free. Your apps need that to save their data,`;
  // Only the one that it is about. What is deleted already goes with the program.
  const left = file && file.bytes > taken / 2 && !file.path.endsWith(" (deleted)") ? ` Its biggest file is ${inWorkspace(file.path)} with ${bytes(file.bytes)}.` : "";
  const detail = (over: boolean) => `${why} ${over ? `so Switchyard stopped it.${left}` : `but Switchyard couldn't stop it. Restart ${name}'s computer: beside the conversation, under Computer.`}`;
  const fingerprint = `filling:${keyOf(work)}`;
  const again = notOver().some((one) => one.fingerprint === fingerprint);
  const { ended, conversationId } = await stopRunaway(work, { title, detail, again });
  const incident = await openIncident({
    kind: "disk", fingerprint, title, detail: detail(ended),
    ...(conversationId ? {} : { evidence: await evidence({ facts: [`The program is “${program}”. It was started in ${folder}.`] }) }),
  });
  if (!ended) return;
  // The words themselves say that it is over. On the phone, that is one message.
  if (!again) ignoreIncident(incident.id);
  closeIncident(fingerprint, `Stopped ${what} before the disk was full`);
}

export async function whatUsesMemory(): Promise<Share[]> {
  const running = await within(docker.listContainers());
  const shares = new Map<string, Share>();
  await Promise.all(running.map(async ({ Id, Labels, Names }) => {
    const size = await within(docker.getContainer(Id).stats({ stream: false, "one-shot": true })).then((stats) => toSample(stats).memUsed, () => 0);
    const { name: what, app } = ownerOf(Labels, Names);
    shares.set(what, { what, app, size: (shares.get(what)?.size ?? 0) + size });
  }));
  return [...shares.values()].sort((a, b) => b.size - a.size).slice(0, 8);
}

/** Something that is no app, and Docker says that it has a limit of its own or is gone. Then the computer has memory left, and that is no drama. */
async function onlyItsOwnLimit({ container, name }: { container: string; name: string }): Promise<boolean> {
  const limit = await within(docker.getContainer(container).inspect()).then(({ HostConfig }) => HostConfig.Memory ?? 0, () => null);
  if (limit === 0) return false;
  const title = `${OURS[name]?.replace(/^t/, "T") ?? `“${name}”`} ran out of memory`;
  if (!listActivity({ since: Date.now() - 60 * MINUTE }).some((entry) => entry.title === title)) {
    recordActivity({
      actor: SYSTEM, action: "watch.memory", title, result: "failed",
      detail: `It needed more than ${limit ? `the ${memorySize(limit)} ` : ""}it may use, so the system stopped something in it.${OURS[name] ? "" : " It isn't one of your apps."}`,
    });
  }
  return true;
}

/** The system counts how often it had to stop a program because no memory was left. */
export async function judgeMemory(): Promise<void> {
  const w = watch();
  const before = w.stops;
  const stops = await kernelStops();
  if (stops !== null) w.stops = stops;
  const known = isOpen("memory:computer");
  const { memory, within: inside, uptime } = w.machine;
  // Nothing that ran then is still running.
  if (known && uptime !== null && Date.now() - uptime * 1000 > known.openedAt) closeIncident("memory:computer", "This computer was started again since it ran out of memory");
  if (stops === null || before === undefined || stops <= before) {
    if (known && Date.now() - Math.max(known.openedAt, w.startedAt, w.stoppedAt ?? 0) > QUIET_MS) closeIncident("memory:computer", "This computer had enough memory for half an hour");
    return;
  }
  // Docker says a moment later which app was hit, if it was one.
  await new Promise((resolve) => { setTimeout(resolve, 2_000).unref(); });
  const hit = [...w.crashes].flatMap(([app, crashes]) => (appCalled(app) ? crashes : [])).filter(({ at, memory, code }) => Date.now() - at < 20_000 && (memory || code === 137));
  for (const crash of hit) if (!crash.memory) Object.assign(crash, { memory: true, told: false });
  if (hit.length || (w.starved && Date.now() - w.starved.at < 20_000 && await onlyItsOwnLimit(w.starved))) return;
  w.stoppedAt = Date.now();
  const users = await whatUsesMemory().catch(() => []);
  await openIncident({
    kind: "memory", fingerprint: "memory:computer", title: "This computer ran out of memory",
    detail: `The system had to stop a program to keep going.${users.length ? ` The most memory is used by ${list(users.slice(0, 2).map(({ what, size }) => `${what} (${memorySize(size)})`))}.` : ""} `
      + `If this happens again, stop an app that you don't need${inside ? `, or give ${inside} more memory in its settings` : ""}.`,
    evidence: evidence({
      facts: [
        `On ${moment(w.stoppedAt)} the system had stopped ${stops - before} program${stops - before === 1 ? "" : "s"} because no memory was left. It was none of the owner's apps.`,
        memory ? `In use now: ${memorySize(memory.used)} of ${memorySize(memory.total)}.` : "",
        ...users.map(({ what, size }) => `${what}: ${memorySize(size)}`),
      ].filter(Boolean),
    }),
  });
}
