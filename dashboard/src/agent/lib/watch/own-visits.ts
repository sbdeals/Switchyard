/** Switchyard's own page checks go through the router like visitors do. Here is what the traffic has to leave out. */
import "server-only";

export interface OwnVisit { host: string; status: number; bytes: number; ms: number }

const g = globalThis as unknown as { __switchyardOwnVisits?: Map<OwnVisit, number> };
const visits = (g.__switchyardOwnVisits ??= new Map());

export function rememberVisit(visit: OwnVisit): void {
  visits.set(visit, Date.now());
}

export function forgetVisit(visit: OwnVisit): void {
  visits.delete(visit);
}

/** Those that the router may still count. One that it hasn't counted after a minute never reached the app. */
export function ownVisits(): OwnVisit[] {
  for (const [visit, at] of visits) if (Date.now() - at > 60_000) visits.delete(visit);
  return [...visits.keys()];
}
