/** What the engine has written down of a conversation. It is all there, also what nobody has listened to. */
import type { Note } from "./link";

/** Its word for an answer without any. */
const EMPTY = "(empty)";

/** How an answer ended. `broken`: the engine was restarted or crashed. */
export interface Written { text: string; how: "whole" | "empty" | "broken" | "failed"; code?: string }
/** One of its helpers or programs came back, and what the assistant said to that. */
export interface Report extends Written { name: string; at: number; about: string }

const textOf = ({ content, text }: Note): string => (typeof content === "string" ? content : text ?? "").trim();

/** Under which names this was sent. The engine takes what waits together, and then it is several. */
const namesOf = ({ display_metadata }: Note): unknown[] => [display_metadata?.submission_id, ...((display_metadata?.submission_ids as unknown[] | undefined) ?? [])].filter(Boolean);

/** Everything up to the next thing that it was told. */
function answerFrom(notes: readonly Note[], from: number): Written {
  const rest = notes.slice(from + 1);
  const next = rest.findIndex((note) => note.role === "user" && namesOf(note).length > 0);
  const lines = (next < 0 ? rest : rest.slice(0, next)).filter(({ role }) => role === "assistant");
  const text = lines.filter(({ display_kind }) => !display_kind).map(textOf).filter((one) => one && one !== EMPTY).join("\n\n");
  const failed = lines.find(({ display_kind }) => display_kind === "failed_turn");
  const surface = failed?.display_metadata?.error_surface as { code?: string } | undefined;
  if (surface) return { text, how: "failed", code: surface.code };
  if (failed || lines.some(({ display_metadata }) => display_metadata?.interrupted)) return { text, how: "broken" };
  const last = lines.at(-1);
  return { text, how: last && textOf(last) !== EMPTY ? "whole" : "empty" };
}

/** What it answered to this question. Null: it doesn't know the question. */
export function answerIn(notes: readonly Note[], question: string): Written | null {
  const from = notes.findIndex((note) => note.role === "user" && namesOf(note).includes(question));
  return from < 0 ? null : answerFrom(notes, from);
}

export const reportsIn = (notes: readonly Note[]): Report[] => notes.flatMap((note, index) => {
  const [name] = namesOf(note);
  return note.role === "user" && note.display_kind && note.display_kind !== "hidden" && name
    ? [{ ...answerFrom(notes, index), name: String(name), at: Math.round((note.timestamp ?? 0) * 1000), about: textOf(note) }] : [];
});
