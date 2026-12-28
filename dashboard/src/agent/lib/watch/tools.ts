/** What an assistant can do with this part. */
import "server-only";
import { bytes, memorySize } from "../../components/shell/words";
import type { Actor } from "../core/types";
import { tool } from "../gateway/registry";
import { ago } from "../gateway/tools/look";
import type { Tool } from "../gateway/types";
import { allowedProjects, stateOf } from "../gateway/workspace";
import { isBreakdown, type MachineStatus } from "../watch-types";
import { conditionOf, healthOf, heldSince, isPartlyOff } from "./apps";
import { whatTakesRoom, whatUsesMemory, type Share } from "./computer";
import { listIncidents } from "./incidents";
import { watch, type WatchedApp } from "./memory";
import { seen } from "./seen";

const percent = (share: number) => `${Math.round(share * 100)}%`;
const memoryOf = ({ used, total }: { used: number; total: number }) => `${memorySize(used)} of ${memorySize(total)} in use`;

function linesOf({ cpu, memory, disk, gpu, temperature, uptime, within }: MachineStatus): string[] {
  const card = gpu && [
    gpu.name, gpu.used === null ? "how busy it is: UNKNOWN" : `${percent(gpu.used)} busy`,
    gpu.memoryUsed !== null && gpu.memoryTotal !== null && memoryOf({ used: gpu.memoryUsed, total: gpu.memoryTotal }),
    gpu.temperature !== null && `${gpu.temperature} °C`,
  ].filter(Boolean).join(", ");
  return [
    `Processor: ${cpu ? `${percent(cpu.used)} busy (${cpu.cores} cores)` : "UNKNOWN"}`,
    `Memory: ${memory ? memoryOf(memory) : "UNKNOWN"}`,
    `Disk: ${disk ? `${bytes(disk.used)} of ${bytes(disk.total)} in use, ${bytes(disk.total - disk.used)} free` : "UNKNOWN"}`,
    `Graphics card: ${card ?? "UNKNOWN (there is none, or it can't be asked)"}`,
    `Temperature: ${temperature === null ? "UNKNOWN" : `${temperature} °C`}`,
    `Switched on: ${uptime === null ? "UNKNOWN" : ago(Date.now() - uptime * 1000, Date.now())}`,
    ...(within ? [`These numbers are only about the share of the computer that ${within} has.`] : []),
  ];
}

/** From memory, so that nobody has to wait for Dokploy just when something is wrong. */
function appsFor(actor: Actor): WatchedApp[] {
  const allowed = allowedProjects(actor);
  return [...watch().apps.values()].filter(({ service }) => allowed === "all" || allowed.includes(service.projectId));
}

/** An assistant doesn't learn here either which apps there are in projects it may not see. */
function asSeenBy(actor: Actor, shares: Share[]): Share[] {
  if (allowedProjects(actor) === "all") return shares;
  const mine = new Set(appsFor(actor).map(({ service }) => service.id));
  const other: Share = { what: "other programs", size: 0 };
  return shares.flatMap((share) => {
    if (share.app === undefined || (share.app && mine.has(share.app))) return [share];
    other.size += share.size;
    return other.size === share.size ? [other] : [];
  });
}

/** Codex gives up after a minute. */
const PATIENCE_MS = 45_000;

const machineStatus = tool<{ details?: "memory" | "disk" }>({
  name: "machine_status", title: "See how this computer is doing", risk: "look",
  description: "Shows how the computer itself is doing: processor, memory, disk, graphics card and temperature. With details it also lists what uses the most memory or disk.",
  input: {
    type: "object",
    properties: { details: { type: "string", enum: ["memory", "disk"], description: "Leave it out unless you need to know what uses it. disk can take a minute" } },
  },
  doing: ({ details }) => (details ? `Looking at what uses the ${details}` : "Looking at how this computer is doing"),
  run: async ({ details }, { actor }) => {
    const { machine } = watch();
    const text = linesOf(machine);
    if (details) {
      const shares = await (details === "disk" ? whatTakesRoom(machine.disk?.used ?? 0, PATIENCE_MS) : whatUsesMemory()).then((all) => asSeenBy(actor, all), () => null);
      text.push(shares?.length ? "In use by:" : `What uses it: UNKNOWN${shares ? "" : ", because Docker hasn't answered yet. Ask again in a minute."}`);
      for (const { what, size, note } of shares ?? []) text.push(`- ${what}: ${details === "memory" ? memorySize(size) : bytes(size)}${note ? ` (${note})` : ""}`);
    }
    return { ok: true, summary: details ? `Looked at what uses the ${details}` : "Looked at how this computer is doing", text: text.join("\n") };
  },
});

const openProblems = tool<Record<string, never>>({
  name: "open_problems", title: "See what is wrong", risk: "look",
  description: "Lists what is wrong right now: apps that stop by themselves, pages that don't open, a full disk, certificates that end. Call it first when something doesn't work.",
  input: { type: "object", properties: {} },
  doing: () => "Looking for problems",
  run: async (_, { actor }) => {
    if (!watch().lookedAt) return { ok: true, text: "UNKNOWN: Switchyard hasn't looked at the apps yet. Ask again in a minute.", summary: "Looked for problems: nothing is known yet" };
    const apps = appsFor(actor);
    const now = Date.now();
    const everything = allowedProjects(actor) === "all";
    const incidents = listIncidents().filter(({ closedAt, target }) => !closedAt && (!target || everything || apps.some(({ service }) => service.id === target.id)));
    const lines = incidents.map(({ kind, title, detail, openedAt, state, target, mended }) => {
      if (mended) return `- ${title} (began ${ago(openedAt, now)}). It ${kind === "page" ? "opens" : "runs"} again. It is over once it has stayed like that for a while.`;
      const more = state === "ignored" ? ", the owner knows and doesn't want to hear about it" : state === "looking" ? ", an assistant is looking into it" : "";
      // What is wrong with the computer can name any app.
      return `- ${title} (began ${ago(openedAt, now)}${more})${everything || target ? `: ${detail}` : ""}`;
    });
    const away = now - watch().lookedAt > 2 * 60_000 ? "Dokploy" : apps.some(({ unknown }) => unknown) ? "Docker" : null;
    if (away) lines.unshift(`- Whether the apps run is UNKNOWN right now, because ${away} doesn't answer. The rest is what was known before.`);
    let latest = 0;
    let pages = 0;
    for (const app of apps) {
      const { service } = app;
      const { held, page } = healthOf(app) ?? {};
      if (page) { pages++; latest = Math.max(latest, page.checkedAt); }
      if (incidents.some((one) => one.target?.id === service.id && isBreakdown(one))) continue;
      // Not an incident: it never worked, or it only just began.
      const hold = held ? ` Part of it was frozen or stopped ${ago(heldSince(app), now)}, probably to copy its saved data or to put it back. Leave it alone for now: if it doesn't go on by itself, Switchyard says so.`
        : isPartlyOff(app) ? ` Somebody stopped a part of it by hand ${ago(heldSince(app), now)}, so perhaps it is meant to be off.` : "";
      const condition = conditionOf(service);
      if (condition === "down" || (condition === "up" && service.runtime?.health === "degraded")) lines.push(`- ${service.name}: ${stateOf(service).words}.${hold}`);
      if (condition !== "down" && page?.problem) lines.push(`- ${service.name}: ${page.problem}${hold || (seen(service.id).page?.opened ? "" : " It has never opened.")}`);
    }
    const looked = pages ? `It opened ${pages === 1 ? "one page" : `${pages} pages`}, the last one ${ago(latest, now)}.` : "None of the apps has a page that it could open.";
    return {
      ok: true, summary: `Looked for problems: ${lines.length ? `${lines.length} found` : "none that are known"}`,
      text: lines.length ? lines.join("\n") : `Nothing is wrong that Switchyard knows of. ${looked}`,
    };
  },
});

export const watchTools: readonly Tool[] = [machineStatus, openProblems];
