import { CopyButton } from "@/agent/components/settings/CopyButton";

/** A line for the terminal, to copy. */
export function ToType({ text }: { text: string }) {
  return (
    <span className="mt-2 flex items-start gap-1 rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-code-bg)] py-1.5 pl-3 pr-1.5">
      <code className="min-w-0 flex-1 py-1 font-mono text-xs leading-relaxed text-[var(--color-fg)] [overflow-wrap:anywhere]">{text}</code>
      <CopyButton text={text} label="Copy what to type" className="grid size-8 shrink-0 place-items-center rounded-md text-[var(--color-fg-muted)] transition-colors hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-fg)]" />
    </span>
  );
}
