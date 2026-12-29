/** What is set up, as it stands in the notebook. Passwords and keys are in the vault. */
import "server-only";
import { randomInt } from "node:crypto";
import { one, run, transaction } from "../core/db";
import { publish } from "../core/live";
import { dropSecret, putSecret, secretInfo, takeSecret } from "../core/vault";
import type { GeneratedHost, Service } from "../dokploy";
import { KIT_IDS, KITS, PARTS, type FilmFolder, type KitId, type PartId } from "./catalogue";
import type { Place } from "./place";

interface Common {
  /** `making`: begun, and not at its end yet. */
  state: "making" | "ready";
  /** What the tools have to know from inside of the app: ids of users, fields and tags. */
  ids: Record<string, string | number>;
  /** The app turned the assistant's key down. */
  refused?: true;
}

/** An app that runs here. */
export interface Here extends Common {
  where: "here";
  composeId: string | null;
  appName: string | null;
  domain: GeneratedHost;
  /** Films: folders of this computer that are shown as well. */
  folders: FilmFolder[];
  /** Films: what one types into a television. */
  screens: string | null;
}

/** The owner's own one, somewhere else. */
export interface Elsewhere extends Common {
  where: "elsewhere";
  /** As the owner opens it. */
  address: string;
  /** As it is called from here. Another one if it runs on this very computer. */
  call: string;
  /** What it calls itself: "Lake house". */
  name: string;
}

export type PartState = Here | Elsewhere;

export interface KitState {
  projectId: string | null;
  parts: Partial<Record<PartId, PartState>>;
  place: Place | null;
}

interface Row { project_id: string | null; details: string }

export function kitState(kit: KitId): KitState {
  const row = one<Row>("SELECT project_id, details FROM kits WHERE id = ?", kit);
  const { parts = {}, place = null } = row ? JSON.parse(row.details) as Partial<KitState> : {};
  return { projectId: row?.project_id ?? null, parts, place };
}

/** `change` gets what stands there now, so that two writers don't undo each other. */
export function changeKit(kit: KitId, change: (now: KitState) => void): void {
  transaction(() => {
    const now = kitState(kit);
    change(now);
    const states = KITS[kit].parts.flatMap((part) => now.parts[part]?.state ?? []);
    const at = Date.now();
    if (!states.length && !now.projectId) return run("DELETE FROM kits WHERE id = ?", kit);
    run(
      `INSERT INTO kits (id, state, project_id, details, installed_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET state = excluded.state, project_id = excluded.project_id, details = excluded.details, updated_at = excluded.updated_at`,
      kit, states.length && states.every((state) => state === "ready") ? "ready" : "making", now.projectId, JSON.stringify({ parts: now.parts, place: now.place }), at, at,
    );
  });
  publish({ type: "settings", area: "kits" });
}

export const partState = (part: PartId): PartState | null => kitState(PARTS[part].kit).parts[part] ?? null;

export function changePart(part: PartId, change: Partial<Here> | Partial<Elsewhere> | null): void {
  changeKit(PARTS[part].kit, ({ parts }) => {
    if (change) parts[part] = { ...parts[part], ...change } as PartState;
    else delete parts[part];
  });
}

/**
 * The app of a part among those that there are. One that has its data counts as
 * well, such as one that was put back from a copy: a second app on the same data
 * would ruin it.
 */
export function appOf(part: PartId, services: readonly Service[]): Service | undefined {
  const state = partState(part);
  return services.find(({ id }) => state?.where === "here" && id === state.composeId)
    ?? services.find((one) => one.kind === "compose" && one.composeFile?.includes(PARTS[part].volumes[0]));
}

/** What can be used now. Asked for every list of tools, so it only looks into the notebook. */
export const readyParts = (): PartId[] => KIT_IDS.flatMap((kit) => {
  const { parts } = kitState(kit);
  return KITS[kit].parts.filter((part) => parts[part]?.state === "ready");
});

/**
 * owner, family: passwords of people. key, familyKey: what the tools sign in
 * with. seal: what the app itself encrypts with.
 */
export type SecretKind = "owner" | "family" | "key" | "familyKey" | "seal";

const nameOf = (part: PartId, kind: SecretKind) => `kit.${part}.${kind}`;
export const readSecret = (part: PartId, kind: SecretKind): string | null => takeSecret(nameOf(part, kind));
export const keepSecret = (part: PartId, kind: SecretKind, value: string | null): void => (value ? putSecret(nameOf(part, kind), value) : dropSecret(nameOf(part, kind)));

/** For a new start. The passwords belong to what is in the app, and that can come back from a copy long after it was deleted. */
export function forgetSecrets(part: PartId): void {
  for (const { name } of secretInfo(`kit.${part}.`)) dropSecret(name);
}

/** Without letters that look like others: somebody may have to type it with a remote control. */
const LETTERS = "abcdefghjkmnpqrstuvwxyz23456789";
const letters = (count: number) => Array.from({ length: count }, () => LETTERS[randomInt(LETTERS.length)]).join("");

/** The password there is, or a new one. It is in the vault before anybody uses it. */
export function ownSecret(part: PartId, kind: SecretKind): string {
  const known = readSecret(part, kind);
  if (known) return known;
  const made = kind === "seal" ? letters(50) : [4, 4, 4, 4].map(letters).join("-");
  keepSecret(part, kind, made);
  return made;
}
