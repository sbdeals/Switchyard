import type { Incident } from "@/agent/lib/core/types";
import type { ProjectNode, Service } from "@/agent/lib/dokploy";
import { resolveServiceState } from "@/agent/lib/service-meta";
import { isBreakdown, type AppHealth, type MachineStatus, type Yard } from "@/agent/lib/watch-types";
import { bytes, memorySize } from "@/agent/components/shell/words";

export type Tone = "ok" | "busy" | "bad" | "off" | "wait";

export interface CardState {
  tone: Tone;
  /** What matters about this app right now. */
  line: string;
  /** Who can open it. Left out: nobody can right now, or nobody knows. */
  who?: string;
  everyone?: boolean;
}

/** What runs again only has to stay on for a while. What still works, but only until somebody does something, waits for the owner. The rest is broken. */
export function toneOf({ kind, target, mended }: Incident, yard: Yard | null): "ok" | "wait" | "bad" {
  if (mended) return "ok";
  if (kind === "certificate" && target && yard?.health[target.id]?.page?.ok === false) return "bad";
  return ["disk", "certificate", "backup"].includes(kind) ? "wait" : "bad";
}

const wrongNow = (yard: Yard | null): Incident[] => (yard?.problems ?? []).filter(({ mended }) => !mended);

/** "“shop” keeps stopping" is "Keeps stopping" on the card of the shop. */
function without(title: string, name: string): string {
  const rest = title.replace(`“${name}” `, "");
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

function lineOf(service: Service, yard: Yard | null, now: { working: boolean; waiting: boolean; name: string }): Pick<CardState, "tone" | "line"> {
  if (now.waiting) return { tone: "wait", line: "Waiting for your OK" };
  if (now.working) return { tone: "busy", line: `${now.name} is on it` };
  const { runtime, serverId } = service;
  const state = resolveServiceState(service.status, runtime, service);
  if (state === "deploying") return { tone: "busy", line: runtime?.health === "running" ? "Being updated…" : "Being put online…" };
  if (state === "queued") return { tone: "busy", line: "Waiting for its turn…" };
  if (state === "stopped") return { tone: "off", line: "Stopped" };
  if (state === "idle") return { tone: "off", line: "Not online yet" };

  const troubles = wrongNow(yard).filter(({ target }) => target?.id === service.id);
  const trouble = troubles.find(isBreakdown) ?? troubles[0];
  const { held, stopped, page } = yard?.health[service.id] ?? {};
  // The owner has said "I know".
  const bad = yard?.ignored.includes(service.id) ? "off" : "bad";
  if (trouble?.kind === "crash" || trouble?.kind === "memory") return { tone: "bad", line: without(trouble.title, service.name) };
  if (state === "checking") return { tone: "busy", line: "Starting…" };
  if (state === "error" || (service.status === "error" && runtime?.total === 0)) return { tone: bad, line: "Couldn't be put online" };
  if (held && (state === "not-running" || state === "degraded" || page?.ok === false)) return { tone: "busy", line: "On hold for a moment" };
  if (state === "not-running") return { tone: bad, line: "Not running" };
  if (state === "degraded" && runtime) return { tone: stopped ? "off" : bad, line: `${runtime.running} of ${runtime.total} parts running` };
  const problem = page?.problem?.replace(/\.$/, "");
  if (page && !page.ok) {
    if (page.settling) return { tone: "busy", line: "Its page doesn't open yet" };
    return { tone: trouble ? "bad" : bad, line: problem ?? "Its page doesn't open" };
  }
  if (trouble) return { tone: toneOf(trouble, yard), line: without(trouble.title, service.name) };
  if (page) return { tone: "ok", line: problem ?? `Its page opens${page.ms === null ? "" : ` · ${Math.round(page.ms)} ms`}` };
  if (!runtime) return { tone: "off", line: serverId ? "On another computer, not watched from here" : "Its state can't be seen right now" };
  if (service.kind !== "database" && service.domains.some(({ off }) => !off)) return { tone: "off", line: "Running, its page isn't checked yet" };
  return { tone: "ok", line: "Running" };
}

export function cardState(service: Service, yard: Yard | null, now: { working: boolean; waiting: boolean; name: string }): CardState {
  const state = lineOf(service, yard, now);
  const reach = yard?.health[service.id]?.reach;
  if (!reach) return state;
  const words: Record<AppHealth["reach"], string> = {
    public: "Everyone can open it", home: "Only in your own network", computer: "Only on this computer",
    inside: yard.walled.includes(service.projectId) ? `Only inside ${service.projectName}` : "Only for your other apps",
  };
  return { ...state, who: words[reach], everyone: reach === "public" };
}

export interface Fence { id: string; name: string; services: Service[]; walled: boolean }

/** Projects with apps, in the order of the workspace. Empty ones would only be empty boxes. */
export function fences(projects: readonly ProjectNode[], services: readonly Service[], walled: readonly string[]): Fence[] {
  return projects
    .map((project) => ({
      id: project.projectId,
      name: project.name,
      walled: walled.includes(project.projectId),
      services: services.filter((service) => service.projectId === project.projectId),
    }))
    .filter((fence) => fence.services.length > 0);
}

/** The headline: is everything all right? `about`: what isn't, in the owner's words. */
export function headline(services: readonly Service[], yard: Yard | null): { ok: boolean; text: string; about?: string } {
  // When no page of any app opens, that is a problem of this computer, and none of the apps can help it.
  const problems = wrongNow(yard);
  const own = yard && problems.some(({ kind, target }) => kind === "page" && !target) ? { ...yard, health: {} } : yard;
  const toneFor = (service: Service) => cardState(service, own, { working: false, waiting: false, name: "" }).tone;
  const sick = services.filter((service) => ["bad", "wait"].includes(toneFor(service)) || problems.some(({ target }) => target?.id === service.id));
  const apart = problems.some(({ target }) => !services.some(({ id }) => id === target?.id));
  const named = (many: string) => [sick.length > 1 ? many : sick[0]?.name, apart && "this computer"].filter(Boolean).join(" and ");
  if (sick.length || apart) {
    return { ok: false, text: `${named(`${sick.length} apps`).replace(/^this/, "This")} ${sick.length + Number(apart) > 1 ? "need" : "needs"} a look.`, about: named("my apps") };
  }
  if (services.length === 0) return { ok: true, text: "Nothing is online yet." };
  if (services.some(({ runtime, serverId, status }) => !runtime && !serverId && status !== "idle")) return { ok: true, text: "Not everything can be seen right now." };
  return { ok: true, text: runningText(services, (service) => toneFor(service) === "off", yard) };
}

function runningText(services: readonly Service[], quiet: (service: Service) => boolean, yard: Yard | null): string {
  const state = (service: Service) => resolveServiceState(service.status, service.runtime, service);
  const coming = services.filter((service) => ["deploying", "queued"].includes(state(service)) && service.runtime?.health !== "running");
  if (coming.length) return `${coming.length > 1 ? `${coming.length} apps are` : `${coming[0].name} is`} being put online.`;
  const isOff = (service: Service) => ["stopped", "idle"].includes(state(service));
  // Somebody stopped it or a part of it, or has said "I know".
  const off = services.filter((service) => isOff(service) || (quiet(service) && (state(service) === "degraded" || yard?.ignored.includes(service.id))));
  if (off.length === 0) return "Everything is running.";
  if (off.length < services.length) return off.length > 1 ? `All but ${off.length} apps are running.` : `Everything but ${off[0].name} is running.`;
  if (!off.every(isOff)) return "Nothing new to report.";
  if (off.length > 1) return "Nothing is online right now.";
  return state(off[0]) === "idle" ? "Nothing is online yet." : `${off[0].name} is stopped.`;
}

export interface Meter { label: string; value: string; share: number | null; tone: "ok" | "wait" | "bad" }

const percent = (share: number) => `${Math.round(share * 100)}%`;
const memoryOf = ({ used, total }: { used: number; total: number }) => {
  const [part, whole] = [memorySize(used), memorySize(total)];
  return `${part.split(" ")[1] === whole.split(" ")[1] ? part.split(" ")[0] : part} of ${whole}`;
};

/** How this computer is doing. A graphics card has a place only where there is one. */
export function meters(yard: Yard): Meter[] {
  const { cpu, memory, disk, gpu } = yard.machine;
  const tone = (kind: Incident["kind"]) => { const trouble = yard.problems.find((one) => one.kind === kind && !one.target); return trouble ? toneOf(trouble, yard) : "ok"; };
  const card = gpu?.memoryUsed != null && gpu.memoryTotal ? { used: gpu.memoryUsed, total: gpu.memoryTotal } : null;
  return [
    { label: "Processor", value: cpu ? percent(cpu.used) : "unknown", share: cpu?.used ?? null, tone: "ok" },
    { label: "Memory", value: memory ? memoryOf(memory) : "unknown", share: memory && memory.used / memory.total, tone: tone("memory") },
    { label: "Disk", value: disk ? `${bytes(disk.total - disk.used)} free` : "unknown", share: disk && disk.used / disk.total, tone: tone("disk") },
    ...(gpu ? [{
      label: "Graphics card", tone: "ok" as const, share: gpu.used ?? (card && card.used / card.total),
      value: gpu.used !== null ? percent(gpu.used) : card ? memoryOf(card) : gpu.name,
    }] : []),
  ];
}

function lasting(seconds: number): string {
  const [count, what] = seconds < 3600 ? [seconds / 60, "minute"] : seconds < 2 * 86_400 ? [seconds / 3600, "hour"] : [seconds / 86_400, "day"];
  return `${Math.floor(Number(count))} ${what}${Math.floor(Number(count)) === 1 ? "" : "s"}`;
}

/** The rest about this computer, in one line. */
export function restOf({ gpu, temperature, uptime, within }: MachineStatus): string {
  const unknown = [!gpu && "graphics card", temperature === null && "temperature"].filter(Boolean).join(" and ");
  const line = [
    within && `only the share of ${within}`,
    [temperature !== null && `${gpu?.temperature != null ? "processor" : "temperature"} ${Math.round(temperature)} °C`, gpu?.temperature != null && `graphics card ${Math.round(gpu.temperature)} °C`].filter(Boolean).join(", "),
    unknown && `${unknown} unknown`,
    uptime !== null && `on for ${lasting(uptime)}`,
  ].filter(Boolean).join(" · ");
  return line.charAt(0).toUpperCase() + line.slice(1);
}
