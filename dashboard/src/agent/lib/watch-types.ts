/** What Switchyard sees when it looks at the apps and at this computer. */
import type { Incident, IncidentKind } from "./core/types";

export interface AppHealth {
  serviceId: string;
  /** Somebody froze or stopped a part of it, as for a copy of its saved data, and will let it go on. */
  held?: boolean;
  /** Somebody stopped a part of it past Dokploy, and hasn't started it again. */
  stopped?: boolean;
  /** Its page as a visitor gets it. null: it has no page. */
  page: {
    url: string;
    ok: boolean;
    status: number | null;
    ms: number | null;
    checkedAt: number;
    /** In plain words: "Its page answers with an error (500: a problem inside the app)." Also when it answers, but not with a page. */
    problem?: string;
    /** It was changed a moment ago and may still be starting, or what it needs is away for a while. */
    settling?: boolean;
  } | null;
  /** Who can open it: everyone, this network, only this computer, or only apps in the same project. */
  reach: "public" | "home" | "computer" | "inside";
}

/** Where the owner hears of a problem when nobody looks at the page. GET /api/agent/news */
export interface News {
  /** The names of the channels, in the order in which they are tried. */
  names: string[];
  /** Channels that Switchyard can't use, such as Dokploy's e-mail. */
  others: string[];
  /** Switched off where Switchyard is started. */
  off: boolean;
  /** Dokploy's page, where channels are made. */
  page: string;
}

export interface MachineStatus {
  /** 0 to 1 over all cores. */
  cpu: { used: number; cores: number } | null;
  memory: { used: number; total: number } | null;
  disk: { used: number; total: number } | null;
  gpu: { name: string; used: number | null; memoryUsed: number | null; memoryTotal: number | null; temperature: number | null } | null;
  /** The processor's, in °C. */
  temperature: number | null;
  /** Seconds since it was switched on. */
  uptime: number | null;
  /** On a Mac or Windows computer these numbers are only about the share that Docker has: "Docker Desktop". */
  within?: string;
}

/** The app itself doesn't work. That one of its certificates ends soon says nothing about that, and must not hide it. */
export const isBreakdown = ({ kind }: { kind: IncidentKind }): boolean => kind === "crash" || kind === "memory" || kind === "page";

/** GET /api/agent/yard */
export interface Yard {
  /** By the id of the app. One that is missing was not looked at: it is off, or new. */
  health: Record<string, AppHealth>;
  machine: MachineStatus;
  /** Projects with a wall around them. */
  walled: string[];
  /** What is wrong right now, the newest first. */
  problems: Incident[];
  /** Apps that don't work, which the owner knows and doesn't want to hear more of. */
  ignored: string[];
}
