import { cn } from "@/agent/lib/utils";

/** The frame of a page: its name, one line on what it is for, and room for one action. */
export function Page({ title, line, action, wide, children }: {
  title: string; line: string; action?: React.ReactNode; wide?: boolean; children: React.ReactNode;
}) {
  return (
    <main className={cn("mx-auto w-full px-5 pb-20 pt-8 sm:px-8 lg:pt-12", wide ? "max-w-6xl" : "max-w-4xl")}>
      <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
        <div>
          <h1 className="display text-4xl sm:text-5xl">{title}</h1>
          <p className="mt-2.5 max-w-xl text-pretty text-[15px] leading-relaxed text-[var(--color-fg-muted)]">{line}</p>
        </div>
        {action}
      </header>
      <div className="mt-9 grid gap-9">{children}</div>
    </main>
  );
}

/** One card on a page. `lit`: this one is in use. */
export function Card({ lit, className, children }: { lit?: boolean; className?: string; children: React.ReactNode }) {
  return (
    <div className={cn("rounded-2xl border bg-[var(--color-surface)] p-5", lit ? "border-[var(--color-brand)]/60" : "border-[var(--color-border)]", className)}>
      {children}
    </div>
  );
}
