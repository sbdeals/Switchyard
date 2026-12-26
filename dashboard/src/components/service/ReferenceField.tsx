import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { referenceCompletion, type ReferenceCandidate } from "@/lib/variable-references";
import { inputCls } from "./primitives";

interface Props {
  mode: "new" | "row" | "raw";
  label: string;
  value: string;
  disabled: boolean;
  invalid?: boolean;
  onChange: (value: string) => void;
  candidates: ReferenceCandidate[];
}

type Field = HTMLInputElement | HTMLTextAreaElement;

/** Keep focus (and the drawer's dirty guard) on the field during completion. */
export function ReferenceField({ mode, label, value, disabled, invalid, onChange, candidates }: Props) {
  const listId = useId();
  const field = useRef<Field | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const [caret, setCaret] = useState<number | null>(null);
  const [above, setAbove] = useState(false);
  const [index, setIndex] = useState(0);
  const completion = caret === null || disabled ? null : referenceCompletion(value, caret);
  const matches = completion ? candidates.filter(candidate =>
    candidate.suggest && candidate.expression.toLowerCase().includes(completion.query)
  ) : [];
  const selected = index < matches.length ? index : 0;
  const open = matches.length > 0;

  useEffect(() => {
    if (open) list.current?.children[selected]?.scrollIntoView({ block: "nearest" });
  }, [open, selected]);

  function track(input: Field) {
    const rect = input.getBoundingClientRect();
    setAbove(rect.bottom + 200 > window.innerHeight && rect.top > 200);
    setCaret(input.selectionStart === input.selectionEnd ? input.selectionStart : null);
    setIndex(0);
  }

  function choose(candidate: ReferenceCandidate) {
    if (!completion) return;
    const next = value.slice(0, completion.start) + candidate.reference + value.slice(completion.end);
    const position = completion.start + candidate.reference.length;
    onChange(next);
    setCaret(null);
    requestAnimationFrame(() => {
      const input = field.current;
      if (input && input === document.activeElement && input.value === next) {
        input.setSelectionRange(position, position);
      }
    });
  }

  function handleKey(event: KeyboardEvent<Field>) {
    if (!open || event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (event.key === "Escape") setCaret(null);
    else if (event.key === "Enter" || event.key === "Tab") choose(matches[selected]);
    else if (event.key === "ArrowDown") setIndex((selected + 1) % matches.length);
    else if (event.key === "ArrowUp") setIndex((selected + matches.length - 1) % matches.length);
    else return;
    event.preventDefault();
    event.stopPropagation();
  }

  const props = {
    value,
    disabled,
    spellCheck: false,
    autoComplete: "off",
    autoCapitalize: "off",
    autoCorrect: "off",
    "aria-label": label,
    "aria-autocomplete": "list" as const,
    "aria-controls": open ? listId : undefined,
    "aria-activedescendant": open ? `${listId}-${selected}` : undefined,
    "data-escape-handled": open || undefined,
    onBlur: () => setCaret(null),
    onKeyDown: handleKey,
    onSelect: (event: React.SyntheticEvent<Field>) => track(event.currentTarget),
    onChange: (event: React.ChangeEvent<Field>) => {
      track(event.currentTarget);
      onChange(event.currentTarget.value);
    },
    ref: (element: Field | null) => { field.current = element; },
  };
  return (
    <div className="relative flex min-w-0 flex-1 flex-col">
      {mode === "new" ? (
        <input {...props} role="combobox" aria-controls={open ? listId : undefined} aria-expanded={open} placeholder="value" className={`${inputCls} w-full font-mono`} />
      ) : mode === "row" ? (
        <textarea {...props} rows={1} className={`${inputCls} w-full font-mono`} />
      ) : (
        <textarea
          {...props}
          aria-invalid={invalid}
          aria-describedby={invalid ? "dotenv-errors" : undefined}
          placeholder={"DATABASE_URL=postgres://…\nLOG_LEVEL=info"}
          className="min-h-64 flex-1 resize-y rounded-lg border border-[var(--color-border-control)] bg-[var(--color-code-bg)] p-3 font-mono text-xs leading-relaxed text-[var(--color-fg)] outline-none focus:border-[var(--color-brand)] focus-visible:ring-2 focus-visible:ring-[var(--color-brand)]/50"
        />
      )}
      {open && (
        <ul
          ref={list}
          id={listId}
          role="listbox"
          aria-label="Variable references"
          className={`absolute right-0 z-10 max-h-44 w-full min-w-[min(15rem,70vw)] overflow-y-auto rounded-lg border border-[var(--color-border-control)] bg-[var(--color-bg-elevated)] p-1 shadow-lg ${above ? "bottom-full mb-1" : "top-full mt-1"}`}
        >
          {matches.map((candidate, position) => (
            <li
              key={candidate.reference}
              id={`${listId}-${position}`}
              role="option"
              aria-selected={position === selected}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(candidate)}
              className="cursor-pointer rounded-md px-2 py-1 text-xs hover:bg-[var(--color-surface-hover)] aria-selected:bg-[var(--color-surface-hover)]"
            >
              <code className="break-all">{candidate.reference}</code>
              <span className="block truncate text-[var(--color-fg-subtle)]">{candidate.source} · {candidate.preview}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
