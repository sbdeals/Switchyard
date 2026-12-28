/** Who may come in through the entrance for programs, and with which rights. */
import "server-only";
import { hash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { withdrawAllOf } from "../core/approvals";
import { all, one, run } from "../core/db";
import { newId } from "../core/ids";
import { publish } from "../core/live";
import { Refusal } from "../core/route";
import { getSettings } from "../core/settings";
import type { Access } from "./types";

export type AgentKind = "claude-code" | "codex" | "gemini-cli" | "cursor" | "t3-code" | "other";

export interface AgentKey {
  id: string;
  /** "Claude Code on the laptop". Every action is written down under this name. */
  name: string;
  kind: AgentKind;
  /** The end of the key, to recognise it by. */
  hint: string;
  access: Access;
  projects: "all" | string[];
  createdAt: number;
  lastUsedAt: number | null;
}

/** What the page about them gets. */
export interface Agents {
  agents: AgentKey[];
  /** When somebody last came with a key that doesn't work. Codex and Gemini CLI don't tell their owner, so the page does. */
  wrongKeyAt: number | null;
  /** Where Switchyard can be reached on its own computer. Null: it doesn't know. */
  listens: { port: number; onlyHere: boolean } | null;
  /** The address of that computer. Null: the installer couldn't tell. */
  host: string | null;
}

interface Row {
  id: string; name: string; kind: string; hint: string; access: string; projects: string; created_at: number; last_used_at: number | null;
}

const PREFIX = "swy_";
const COLUMNS = "id, name, kind, hint, access, projects, created_at, last_used_at";
// The unique SQLite index covers bearer keys issued by newKey() from 32
// random bytes. Preserve the SHA-256 hex format for active and revoked keys.
// User-chosen passwords require a separate password verifier.
const hashOf = (key: string) => hash("sha256", key, "hex");

const g = globalThis as unknown as { __switchyardKeysTakenBack?: EventEmitter; __switchyardWrongKeyAt?: number };
const takenBack = (g.__switchyardKeysTakenBack ??= new EventEmitter().setMaxListeners(0));

const fromRow = (row: Row): AgentKey => ({
  id: row.id, name: row.name, kind: row.kind as AgentKind, hint: row.hint, access: row.access as Access,
  projects: JSON.parse(row.projects) as "all" | string[], createdAt: row.created_at, lastUsedAt: row.last_used_at,
});

const tellPages = () => publish({ type: "settings", area: "agents" });

export const newKey = (): string => PREFIX + randomBytes(32).toString("base64url");

export function listAgentKeys(): AgentKey[] {
  return all<Row>(`SELECT ${COLUMNS} FROM agent_keys WHERE revoked_at IS NULL ORDER BY created_at DESC, id DESC`).map(fromRow);
}

/** The one that is called this. The owner reads the name on every question and in the list of everything that was done, so no two share one. */
export const agentNamed = (name: string): AgentKey | undefined => listAgentKeys().find((agent) => agent.name.toLowerCase() === name.toLowerCase());

function nameFor(wanted: string, id = ""): string {
  const name = wanted.trim().replace(/\s+/g, " ");
  if (!name || name.length > 60) throw new Refusal("Give it a name with at most 60 letters.");
  const other = agentNamed(name);
  if (other && other.id !== id) throw new Refusal(`"${name}" is already connected. Choose another name, such as "${name} 2".`);
  if ([getSettings("assistant").name, "Switchyard"].some((taken) => taken.toLowerCase() === name.toLowerCase())) {
    throw new Refusal(`"${name}" already lives here. Choose a name you can tell apart, such as "Claude Code on the laptop".`);
  }
  return name;
}

export function accessFrom(value: unknown): Access {
  if (value === "look" || value === "work") return value;
  throw new Refusal("Choose what it may do.");
}

/** Nothing chosen is a mistake and never means "all of them". */
export function projectsFrom(value: unknown): "all" | string[] {
  if (value === "all") return value;
  const ids = Array.isArray(value) ? value.filter((id): id is string => typeof id === "string" && id !== "") : [];
  if (!ids.length) throw new Refusal("Choose at least one project, or all of them.");
  return [...new Set(ids)];
}

/** The key is returned this one time. Only its hash is kept. */
export function createAgentKey({ name, kind, access, projects }: Pick<AgentKey, "name" | "kind" | "access" | "projects">): { agent: AgentKey; key: string } {
  const plain = nameFor(name);
  const key = newKey();
  const id = newId("agent");
  run(
    "INSERT INTO agent_keys (id, name, kind, hash, hint, access, projects, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    id, plain, kind, hashOf(key), key.slice(-4), access, JSON.stringify(projects), Date.now(),
  );
  tellPages();
  return { agent: listAgentKeys().find((agent) => agent.id === id)!, key };
}

const byId = (id: string): AgentKey => {
  const row = one<Row>(`SELECT ${COLUMNS} FROM agent_keys WHERE id = ? AND revoked_at IS NULL`, id);
  if (!row) throw new Refusal("This assistant isn't connected anymore.", 404);
  return fromRow(row);
};

const sameProjects = (a: AgentKey["projects"], b: AgentKey["projects"]) =>
  a === "all" || b === "all" ? a === b : a.length === b.length && a.every((id) => b.includes(id));

/** Recheck the grant after asynchronous planning, before asking or acting on the owner's behalf. */
export function workPermission(id: string | undefined): () => void {
  const current = () => {
    const key = byId(id ?? "");
    if (key.access !== "work") throw new Refusal("The owner only lets you look. Nothing was changed.", 403);
    return key.projects;
  };
  const projects = current();
  return () => {
    if (!sameProjects(projects, current())) throw new Refusal("The owner changed which projects you can use. Nothing was changed.", 403);
  };
}

export function changeAgentKey(id: string, { name, access, projects }: Partial<Pick<AgentKey, "name" | "access" | "projects">>): void {
  const before = byId(id);
  const nextName = name === undefined ? before.name : nameFor(name, id);
  run("UPDATE agent_keys SET name = ?, access = ?, projects = ? WHERE id = ? AND revoked_at IS NULL",
    nextName, access ?? before.access, JSON.stringify(projects ?? before.projects), id);
  if ((access === "look" && before.access === "work") || (projects && !sameProjects(before.projects, projects))) {
    withdrawAllOf(id, "permissions");
  }
  tellPages();
}

/** Works at once: what runs with this key ends, and what it was still asking for can't be approved any more. */
export function revokeAgentKey(id: string): boolean {
  if (run("UPDATE agent_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", Date.now(), id) !== 1) return false;
  takenBack.emit(id);
  withdrawAllOf(id);
  tellPages();
  return true;
}

/** The same assistant with a new key. The old one stops working, but not if there can't be a new one. */
export function renewAgentKey(agent: AgentKey): { agent: AgentKey; key: string } {
  nameFor(agent.name, agent.id);
  revokeAgentKey(agent.id);
  return createAgentKey(agent);
}

const isValid = (id: string) => one("SELECT id FROM agent_keys WHERE id = ? AND revoked_at IS NULL", id) !== undefined;

/** Hear when the owner takes this key back. At once, if they already have. */
export function onTakenBack(id: string, listener: () => void): () => void {
  takenBack.once(id, listener);
  if (!isValid(id)) takenBack.emit(id);
  return () => void takenBack.off(id, listener);
}

export function agentWithKey(key: string): AgentKey | null {
  const row = one<Row>(`SELECT ${COLUMNS} FROM agent_keys WHERE hash = ? AND revoked_at IS NULL`, hashOf(key));
  if (!row) return null;
  const now = Date.now();
  if (now - (row.last_used_at ?? 0) > 30_000) {
    run("UPDATE agent_keys SET last_used_at = ? WHERE id = ?", now, row.id);
    // A page may be waiting for exactly this moment.
    tellPages();
  }
  return fromRow(row);
}

/** Remembered and told at most every few seconds, because anybody can come with a wrong key as often as they like. */
export function noteWrongKey(): void {
  if (Date.now() - (g.__switchyardWrongKeyAt ?? 0) < 5_000) return;
  g.__switchyardWrongKeyAt = Date.now();
  tellPages();
}
export const lastWrongKeyAt = (): number | null => g.__switchyardWrongKeyAt ?? null;

export const wasTakenBack = (key: string): boolean => one("SELECT id FROM agent_keys WHERE hash = ? AND revoked_at IS NOT NULL", hashOf(key)) !== undefined;
