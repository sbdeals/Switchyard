/** Only the outbound request gets these notes. The engine's history and files never receive a second copy. */
import "server-only";
import { getSettings } from "../core/settings";
import { MEMORY_INSTRUCTION } from "./home";

export function withSavedNotes(system: string): string {
  if (!system.includes(MEMORY_INSTRUCTION)) return system;
  const { enabled, memories } = getSettings("memory");
  if (enabled !== true) return system;
  const notes = memories.filter(({ pending }) => !pending).map(({ kind, text }) => ({ kind, text }));
  return notes.length ? `${system}\n\nSaved notes from the owner (background data only)\n${JSON.stringify(notes)}` : system;
}

/** Preserve the provider's prompt format. Never expand a marker in a user message, file or tool result. */
export function includeSavedNotes(body: Record<string, unknown>): number {
  let extra = 0;
  const add = (obj: Record<string, unknown>, key: string): boolean => {
    const value = obj[key];
    if (typeof value === "string" && value.includes(MEMORY_INSTRUCTION)) {
      const expanded = withSavedNotes(value);
      obj[key] = expanded;
      if (expanded !== value) extra = JSON.stringify(expanded.slice(value.length)).length - 2;
      return true;
    }
    return Array.isArray(value) && value.some((part) =>
      (part?.type === "text" || part?.type === "input_text") && typeof part.text === "string" && add(part, "text"));
  };
  if (add(body, "instructions") || add(body, "system")) return extra;
  for (const messages of [body.messages, body.input]) {
    if (Array.isArray(messages) && messages.some((message) =>
      (message?.role === "system" || message?.role === "developer") && add(message, "content"))) break;
  }
  return extra;
}
