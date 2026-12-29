/** What the watch knows right now. Once per process: Next makes several copies of every module. */
import "server-only";
import { publish } from "../core/live";
import type { AppDomain, Service } from "../dokploy";
import type { ProjectWall } from "../walls/types";
import type { MachineStatus } from "../watch-types";
import type { PageCheck } from "./page-check";

export interface WatchedApp {
  service: Service;
  /** Where people open it. */
  address: AppDomain | null;
  page: PageCheck | null;
  checkedAt: number;
  nextAt: number;
  /** After a change its page is asked more often until then. */
  eagerUntil: number;
  asking: boolean;
  /** Good and bad answers in a row. */
  good: number;
  /** Since when it has given only good answers. */
  goodSince: number;
  bad: number;
  badSince: number;
  /** When its page was fine for the first time after the last change. */
  fineAt: number;
  /** Somebody changed, started or stopped it. */
  changedAt: number;
  /** Since when a part of it is frozen, as it is while its saved data is copied. 0: it isn't. */
  frozenSince: number;
  /** Since when it or a part of it doesn't run although it should, or says itself that it isn't well. 0: it's fine. */
  downSince: number;
  /** When that was seen the last time. */
  downAt: number;
  /** Which of its parts should run, but don't, while the others do. */
  missing: string[];
  /** Docker didn't say how it is at the last look. What is known is from before. */
  unknown: boolean;
  /** The container that isn't well. */
  sick: string | null;
  /** The last note about it, so that ten crashes are not ten notes. */
  notedAt: number;
}

/** A program that ended although nobody stopped it. */
export interface Crash {
  at: number;
  container: string;
  /** Which part of several: "worker". */
  part: string;
  code: number | null;
  /** The system stopped it, because there was not enough memory. */
  memory: boolean;
  /** Docker replaced it, because its own health check failed. */
  sick: boolean;
  /** It came back after that. */
  again: boolean;
  told: boolean;
}

interface Watch {
  running: boolean;
  startedAt: number;
  apps: Map<string, WatchedApp>;
  /** By the name that Docker knows the app by. */
  crashes: Map<string, Crash[]>;
  /** Which problems are mended, by fingerprint. */
  mended: Set<string>;
  walled: string[];
  /** Ports of this computer that lead to an app. */
  doors: ProjectWall["doors"];
  machine: MachineStatus;
  asking: number;
  lookedAt: number;
  lookAt: number;
  router: { bad: number; good: number; since: number; checking?: Promise<string | null>; retryAt?: number };
  /** Since when the disk is short, and when the owner was told how much is free. `complete`: also what takes the room. */
  short?: { since: number; told?: { at: number; free: number; complete: boolean } };
  /** The most that was free on the disk in each minute of the last day. */
  free: { minute: number; bytes: number }[];
  /** The last look at what the programs in the assistant's computer have written, while the disk gets short. */
  writers?: { free: number; written: Map<string, number> };
  /** How often the system stopped a program for want of memory since it was switched on, and when it last did. */
  stops?: number;
  stoppedAt?: number;
  /** The last container that ran out of memory, whether it's an app or not. */
  starved?: { at: number; container: string; name: string };
  /** When a certificate was looked at, by address. */
  certificates: Map<string, number>;
  telling?: NodeJS.Timeout;
}

const NOTHING_KNOWN: MachineStatus = { cpu: null, memory: null, disk: null, gpu: null, temperature: null, uptime: null };

const g = globalThis as unknown as { __switchyardWatch?: Watch };
export const watch = (): Watch => (g.__switchyardWatch ??= {
  running: false, startedAt: Date.now(), apps: new Map(), crashes: new Map(), mended: new Set(), walled: [], doors: [], machine: NOTHING_KNOWN,
  asking: 0, lookedAt: 0, lookAt: 0, router: { bad: 0, good: 0, since: 0 }, free: [], certificates: new Map(),
});

/** Open pages load the apps again. Much news at once is one. */
export function tellPages(): void {
  const w = watch();
  w.telling ??= setTimeout(() => { w.telling = undefined; publish({ type: "apps" }); }, 1_000).unref();
}

/** Look at the apps soon, but not all the time while one of them crashes again and again. */
export function lookSoon(): void {
  const w = watch();
  w.lookAt = Math.min(w.lookAt, Math.max(w.lookedAt + 10_000, Date.now() + 1_500));
}

/** Its page may change any moment now. */
export function beEager(app: WatchedApp): void {
  const now = Date.now();
  app.eagerUntil = now + 2 * 60_000;
  app.nextAt = Math.min(app.nextAt, now + 1_000);
}
