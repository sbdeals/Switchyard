"use client";

import { useId, useRef, useState, useTransition } from "react";
import { useDirtyGuard } from "@/components/DirtyGuard";
import { saveServiceNotesAction, saveServiceRoleAction } from "@/lib/client-actions";
import { NODE_ROLES, type CanvasNodeRole } from "@/lib/canvas-node-roles";
import {
  CANVAS_NODE_ROLES,
  capServiceNotesLength,
  isCanvasNodeRole,
  normalizeServiceNotes,
  parseServiceDescription,
  SERVICE_NOTES_MAX_LENGTH,
} from "@/lib/service-notes";
import { inputCls, useFormValues } from "@/components/service/primitives";

export function ServiceNotes({ id, description, inferredRole }: {
  id: string;
  description: string | null;
  inferredRole?: CanvasNodeRole;
}) {
  const parsed = parseServiceDescription(description);
  const { stored, keep } = useFormValues({ notes: parsed.notes });
  const role = useFormValues({ value: parsed.role ?? "auto" as const });
  const activeRole = role.stored.value === "auto" ? inferredRole : role.stored.value;
  const meta = activeRole && NODE_ROLES[activeRole];
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [pending, startTransition] = useTransition();
  const helpId = useId();
  const roleHelpId = useId();
  const editButton = useRef<HTMLButtonElement>(null);
  useDirtyGuard("Service notes", editing && draft !== capServiceNotesLength(stored.notes));

  const finish = () => {
    setEditing(false);
    requestAnimationFrame(() => editButton.current?.focus());
  };

  const save = (change: { notes: string } | { value: CanvasNodeRole | "auto" }) => {
    if (pending) return;
    setError(null);
    setSaved(false);
    startTransition(async () => {
      try {
        const result = "notes" in change
          ? await saveServiceNotesAction(id, change.notes)
          : await saveServiceRoleAction(id, change.value === "auto" ? null : change.value);
        if (!result.ok) {
          setError(result.error);
          return;
        }
        if ("notes" in change) {
          keep(change);
          finish();
        } else {
          role.keep(change);
        }
        setSaved(true);
      } catch {
        setError(`Could not save service ${"notes" in change ? "notes" : "role"}. Please try again.`);
      }
    });
  };
  const saveNotes = () => save({ notes: normalizeServiceNotes(draft) });

  return (
    <div className="mt-3 text-xs">
      {inferredRole && meta && (
        <label className="mb-2 flex flex-wrap items-center gap-1.5 text-[var(--color-fg-muted)]">
          <meta.icon aria-hidden="true" className="size-3.5" style={{ color: meta.accent }} />
          Role
          <select
            aria-label="Service role"
            aria-describedby={roleHelpId}
            title={meta.description}
            value={role.stored.value}
            disabled={editing || pending}
            onChange={(event) => {
              const value = event.target.value;
              if (value === "auto" || isCanvasNodeRole(value)) save({ value });
            }}
            className="min-w-0 max-w-full rounded-md border border-[var(--color-border-control)] bg-[var(--color-surface)] px-2 py-1 text-[var(--color-fg)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand)] disabled:opacity-50"
          >
            <option value="auto">Auto · {NODE_ROLES[inferredRole].label}</option>
            {CANVAS_NODE_ROLES.map((value) => (
              <option key={value} value={value}>{NODE_ROLES[value].label}</option>
            ))}
          </select>
          <span id={roleHelpId} className="sr-only">{meta.description}. Changes save automatically.</span>
        </label>
      )}
      {editing ? (
        <div
          data-escape-handled
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              if (!pending) {
                setError(null);
                finish();
              }
            }
          }}
        >
          <textarea
            autoFocus
            aria-label="Service notes"
            aria-describedby={helpId}
            value={draft}
            onChange={(e) => setDraft(capServiceNotesLength(e.target.value))}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                saveNotes();
              }
            }}
            maxLength={SERVICE_NOTES_MAX_LENGTH}
            readOnly={pending}
            rows={3}
            className={`${inputCls} resize-y`}
          />
          <div id={helpId} className="mt-1 flex justify-between gap-2 text-[10px] text-[var(--color-fg-subtle)]">
            <span>Enter to save · Shift+Enter for newline · Esc to cancel</span>
            <span className="shrink-0">{draft.length}/{SERVICE_NOTES_MAX_LENGTH}</span>
          </div>
          <div className="mt-2 flex items-center gap-3">
            <button type="button" disabled={pending} onClick={saveNotes} className="text-[var(--color-brand)] disabled:opacity-50">
              Save
            </button>
            <button type="button" disabled={pending} onClick={() => { setError(null); finish(); }} className="text-[var(--color-fg-muted)] disabled:opacity-50">
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <button
          ref={editButton}
          type="button"
          aria-label="Edit service notes"
          disabled={pending}
          onClick={() => {
            setDraft(capServiceNotesLength(stored.notes));
            setSaved(false);
            setError(null);
            setEditing(true);
          }}
          className="max-h-28 w-full overflow-auto whitespace-pre-wrap break-words rounded-md text-left text-[var(--color-fg-muted)] hover:text-[var(--color-fg)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand)]"
        >
          {stored.notes || "Add a description…"}
        </button>
      )}
      <div role="status" aria-live="polite" className="mt-1 text-[11px] text-[var(--color-fg-muted)]">
        {pending ? "Saving…" : saved ? "Saved" : ""}
      </div>
      {error && <p role="alert" className="mt-1 text-[var(--color-danger)]">{error}</p>}
    </div>
  );
}
