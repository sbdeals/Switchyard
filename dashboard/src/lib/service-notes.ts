export const SERVICE_NOTES_MAX_LENGTH = 500;

// The server validates this same allowlist without importing canvas UI code.
export const CANVAS_NODE_ROLES = ["input", "ai", "worker", "database", "dashboard", "trigger"] as const;
export type CanvasNodeRole = (typeof CANVAS_NODE_ROLES)[number];

export function isCanvasNodeRole(value: unknown): value is CanvasNodeRole {
  return CANVAS_NODE_ROLES.some((role) => role === value);
}

interface ServiceDescription {
  notes: string;
  role: CanvasNodeRole | null;
}

// Recognize only a complete, versioned final line. Older plain descriptions,
// unknown roles and future marker formats stay visible and editable verbatim.
const ROLE_FOOTER = /(?:^|\n)<!-- switchyard:canvas-role:v1:([a-z]+) -->$/;

export function parseServiceDescription(description: string | null | undefined): ServiceDescription {
  const text = description ?? "";
  const match = ROLE_FOOTER.exec(text);
  if (match && (match[1] === "auto" || isCanvasNodeRole(match[1]))) {
    return { notes: text.slice(0, match.index), role: match[1] === "auto" ? null : match[1] };
  }
  return { notes: text, role: null };
}

/** Editing the role must never trim, normalize or truncate existing notes. */
export function serializeServiceDescription({ notes, role }: ServiceDescription): string {
  // Escape a literal footer typed as notes, even when no override is set.
  if (!role && parseServiceDescription(notes).notes === notes) return notes;
  return `${notes}${notes ? "\n" : ""}<!-- switchyard:canvas-role:v1:${role ?? "auto"} -->`;
}

/** Cap a draft without changing its whitespace or splitting a surrogate pair. */
export function capServiceNotesLength(value: string): string {
  const capped = value.slice(0, SERVICE_NOTES_MAX_LENGTH);
  const last = capped.charCodeAt(capped.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? capped.slice(0, -1) : capped;
}

/** Plain text stored in Dokploy's description field. */
export function normalizeServiceNotes(value: string): string {
  return capServiceNotesLength(value.replace(/\r\n?/g, "\n").trim()).trimEnd();
}

/** The first line for the canvas; existing descriptions need not fit the edit limit. */
export function serviceNotesSubtitle(value: string | null | undefined): string {
  return parseServiceDescription(value).notes.replace(/\r\n?/g, "\n").trim().split("\n", 1)[0]!.trim();
}
