/**
 * The dashboard owns these notes. Enabling the assistant does not enable memory.
 * Only deliberate saves in the owner's Memory panel reach subsequent questions.
 */
import "server-only";
import { createHash } from "node:crypto";
import { runInBox } from "../containers";
import { leaveNoGaps, one, transaction } from "../core/db";
import { Refusal } from "../core/route";
import { changeSettings, getSettings } from "../core/settings";
import { ASSISTANT, ASSISTANT_USER, memoryRoom } from "./home";
import type { Memory, MemoryState } from "./types";

type Kind = Memory["kind"];
const FILES: Record<Kind, string> = { owner: "USER.md", notes: "MEMORY.md" };
const KINDS = Object.keys(FILES) as Kind[];
const BETWEEN = "\n§\n";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const idOf = (kind: Kind, text: string) => `${kind}-${digest(text).slice(0, 12)}`;

export function memoryState(): MemoryState {
  const { enabled, memories } = getSettings("memory");
  return { enabled: enabled === true, memories };
}

export function setMemoryEnabled(enabled: unknown): MemoryState {
  if (typeof enabled !== "boolean") throw new Refusal("Choose whether to use saved notes.");
  transaction(() => changeSettings("memory", { enabled }));
  return memoryState();
}

function cleaned(value: unknown): string {
  const text = typeof value === "string" ? value.replaceAll("§", "").replace(/\s*\n\s*/g, "\n").trim() : "";
  if (!text) throw new Refusal("Write down what it should remember.");
  if (text.length > 500) throw new Refusal("Use at most 500 characters per note.");
  return text;
}

function save(item: Memory, replacing?: string): MemoryState {
  const { enabled, memories } = memoryState();
  if (!enabled) throw new Refusal("Turn on memory before saving a note.", 409);
  if (item.conversationId !== undefined && !one("SELECT 1 FROM conversations WHERE id = ?", item.conversationId)) {
    throw new Refusal("This conversation no longer exists.", 404);
  }
  const existing = memories.find(({ id }) => id === item.id && id !== replacing);
  if (existing && (existing.pending || existing.conversationId !== item.conversationId || replacing)) {
    throw new Refusal("That note is already in Memory. Review the existing note first.", 409);
  }
  if (existing) return memoryState();
  const next = replacing ? memories.with(indexOf(memories, replacing), item) : [...memories, item];
  const used = next.filter(({ kind, pending }) => kind === item.kind && !pending).map(({ text }) => text).join(BETWEEN).length;
  if (used > memoryRoom()[item.kind]) throw new Refusal("There is no room for more. Remove a note first.");
  changeSettings("memory", { memories: next });
  return memoryState();
}

export function addMemory(kind: unknown, value: unknown, source: unknown = null): MemoryState {
  if (kind !== "owner" && kind !== "notes") throw new Refusal("Say whether it is about you or about this server.");
  if (source !== null && typeof source !== "string") throw new Refusal("Choose a conversation.");
  const text = cleaned(value);
  return transaction(() => save({ id: idOf(kind, text), kind, text, ...(source === null ? {} : { conversationId: source }) }));
}

function indexOf(memories: Memory[], id: string): number {
  const at = memories.findIndex((item) => item.id === id);
  if (at < 0) throw new Refusal("This note changed in the meantime. Look at the list again.", 409);
  return at;
}

export function changeMemory(id: string, value: unknown): MemoryState {
  const text = cleaned(value);
  return transaction(() => {
    const { memories } = memoryState();
    const { kind, conversationId } = memories[indexOf(memories, id)];
    return save({ id: idOf(kind, text), kind, text, conversationId }, id);
  });
}

/** Deletion also works when sharing is off or the assistant is asleep. */
export function forgetMemory(id?: string): MemoryState {
  transaction(() => {
    const { memories } = memoryState();
    changeSettings("memory", { memories: id === undefined ? [] : memories.toSpliced(indexOf(memories, id), 1) });
  });
  try { leaveNoGaps(); } catch { console.warn("[assistant] Could not compact the database after deleting notes."); }
  return memoryState();
}

/**
 * One-time upgrade. Old engine notes have no conversation IDs or consent.
 * Save them for review, then clear only files whose contents still match.
 * Never put a recovered note into a prompt until the owner explicitly saves it.
 */
export async function recoverMemories(): Promise<void> {
  if (getSettings("memory").imported) return;
  const run = async (kind: Kind, script: string, ...args: string[]) => {
    const { code, out } = await runInBox(ASSISTANT, ["sh", "-c", script, "sh", FILES[kind], ...args], { user: String(ASSISTANT_USER) });
    if (code !== 0) throw new Error("Older notes could not be recovered.");
    return out;
  };
  for (const kind of KINDS) {
    const contents = await run(kind, `file="/opt/data/memories/$1"
[ ! -e "$file" ] && exit 0
[ -f "$file" ] && [ ! -L "$file" ] && [ "$(wc -c < "$file")" -le 65536 ] || exit 1
cat "$file"`);
    if (!contents) continue;
    const entries = contents.replaceAll("\r\n", "\n").split(BETWEEN).map((text) => text.trim()).filter(Boolean);
    transaction(() => {
      const saved = getSettings("memory");
      const memories = [...saved.memories];
      // A restart between the database commit and file cleanup must not restore a deleted note.
      const seen = new Set([...(saved.recovering ?? []), ...memories.map(({ id }) => id)]);
      for (const text of entries) {
        const id = idOf(kind, text);
        if (!seen.has(id)) memories.push({ id, kind, text, pending: true });
        seen.add(id);
      }
      changeSettings("memory", { memories, recovering: [...seen] });
    });
    await run(kind, `cd /opt/data/memories || exit 1
exec 9>>"$1.lock"; flock -w 5 9 || exit 1
[ "$(sha256sum "$1" | cut -c1-64)" = "$2" ] && rm -f -- "$1"`, digest(contents));
  }
  transaction(() => changeSettings("memory", { imported: true, recovering: undefined }));
}
