import { cn } from "@/agent/lib/utils";

/** One part of the settings: what it is about on the left, what one can choose on the right. */
export function Section({ title, line, children }: { title: string; line: string; children: React.ReactNode }) {
  return (
    <section className="grid gap-4 border-t border-[var(--color-rule)] pt-7 lg:grid-cols-[14.5rem_minmax(0,1fr)] lg:gap-10">
      <div>
        <h2 className="display text-[22px] leading-tight">{title}</h2>
        <p className="mt-2 text-sm leading-relaxed text-[var(--color-fg-muted)]">{line}</p>
      </div>
      <div className="grid min-w-0 content-start gap-3">{children}</div>
    </section>
  );
}

/** One choice: what it means, and its switch or button beside it (on a phone, a wide button goes below the words). `children` go below. */
export function Row({ title, line, action, children, className }: {
  title: React.ReactNode; line?: React.ReactNode; action?: React.ReactNode; children?: React.ReactNode; className?: string;
}) {
  return (
    <div className={cn("rounded-2xl border border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-3.5 sm:px-5", className)}>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="min-w-0 flex-1 basis-52">
          <p className="text-[14.5px] font-medium">{title}</p>
          {line && <p className="mt-0.5 text-[13.5px] leading-relaxed text-[var(--color-fg-muted)]">{line}</p>}
        </div>
        {action && <div className="shrink-0 pt-0.5">{action}</div>}
      </div>
      {children && <div className="mt-3.5">{children}</div>}
    </div>
  );
}

/** What only some want to know, behind its question. */
export function More({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <details className="group rounded-2xl border border-[var(--color-border)] px-4 py-3 sm:px-5">
      <summary className="cursor-pointer text-[13.5px] text-[var(--color-fg-muted)] transition-colors hover:text-[var(--color-fg)] group-open:text-[var(--color-fg)]">{title}</summary>
      <div className="mt-3 max-w-xl">{children}</div>
    </details>
  );
}

/** The list inside it, when it takes several steps. */
export const STEPS = "grid list-decimal gap-2.5 pl-4 text-[13px] leading-relaxed text-[var(--color-fg-muted)] marker:text-[var(--color-fg-subtle)]";

/** Some things can only be done on Dokploy's own page. */
export function AtDokploy({ page }: { page: string }) {
  return (
    <>
      On the computer Switchyard runs on, open <a href={page} target="_blank" rel="noreferrer" className="text-[var(--color-brand)] underline underline-offset-[3px] [overflow-wrap:anywhere]">{page}</a> and
      sign in as you do here. That page belongs to Dokploy, the program that runs your apps.
    </>
  );
}

/** One of several. With the arrow keys as well, because it is a real group of radio buttons. While it is `disabled` it keeps the focus, like Switch. */
export function Choice<T extends string>({ label, name, value, options, disabled, onChange, className }: {
  label: string; name: string; value: T; options: readonly { value: T; title: string; line: string }[]; disabled?: boolean; onChange: (value: T) => void; className?: string;
}) {
  return (
    <fieldset aria-disabled={disabled || undefined} className={cn("grid gap-2", className)}>
      <legend className="sr-only">{label}</legend>
      {options.map((option) => (
        <label
          key={option.value}
          className={cn(
            "flex cursor-pointer items-start gap-3 rounded-xl border px-3.5 py-3 transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-[var(--color-brand)]",
            value === option.value ? "border-[var(--color-brand)]/70 bg-[var(--color-brand)]/8" : "border-[var(--color-border-strong)] hover:border-[var(--color-border-control)]",
          )}
        >
          <input type="radio" name={name} value={option.value} checked={value === option.value} onChange={() => { if (!disabled) onChange(option.value); }} className="sr-only" />
          <span aria-hidden="true" className={cn("mt-1 grid size-3.5 shrink-0 place-items-center rounded-full border", value === option.value ? "border-[var(--color-brand)]" : "border-[var(--color-border-control)]")}>
            {value === option.value && <span className="size-1.5 rounded-full bg-[var(--color-brand)]" />}
          </span>
          <span>
            <span className="block text-[14px] font-medium leading-snug">{option.title}</span>
            <span className="mt-0.5 block text-[13px] leading-relaxed text-[var(--color-fg-muted)]">{option.line}</span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}
