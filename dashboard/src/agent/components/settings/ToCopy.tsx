"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import type { System } from "@/agent/lib/gateway/programs";
import { copyText } from "@/agent/components/shell/copy";
import { button } from "@/agent/components/shell/panel-ui";
import { cn } from "@/agent/lib/utils";

/** If the browser doesn't let us, it is at least selected. */
async function copy(value: string, shown: HTMLElement): Promise<boolean> {
  try {
    await copyText(value);
    return true;
  } catch {
    window.getSelection()?.selectAllChildren(shown);
    return false;
  }
}

function useCopy(value: string) {
  const shown = useRef<HTMLElement>(null);
  const [last, setLast] = useState<{ value: string; worked: boolean } | null>(null);
  useEffect(() => {
    if (!last) return;
    const timer = window.setTimeout(() => setLast(null), 2500);
    return () => window.clearTimeout(timer);
  }, [last]);
  // The line can change under the button: then it isn't the one that was copied any more.
  const worked = last?.value === value ? last.worked : null;
  return { shown, worked, start: async () => setLast({ value, worked: await copy(value, shown.current!) }) };
}

const BY_HAND = "Your browser doesn't let this page copy. It is selected now, so you can copy it by hand.";
const SYSTEMS: readonly { value: System; title: string }[] = [{ value: "unix", title: "Mac or Linux" }, { value: "windows", title: "Windows" }];

/** One thing to copy. A click into it selects all of it. */
export function ToCopy({ value, action, system, onSystem }: { value: string; action: string; system?: System; onSystem?: (system: System) => void }) {
  const { shown, worked, start } = useCopy(value);
  const id = useId();
  return (
    <div className="grid gap-2.5">
      <div className="overflow-hidden rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-code-bg)]">
        {onSystem && (
          <fieldset className="flex gap-1 border-b border-[var(--color-rule)] p-1.5">
            <legend className="sr-only">What runs on that computer</legend>
            {SYSTEMS.map((one) => (
              <label key={one.value} className={cn("cursor-pointer rounded-md px-2.5 py-1 text-[12.5px] transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[var(--color-brand)]", system === one.value ? "bg-[var(--color-surface-hover)] font-medium text-[var(--color-fg)]" : "text-[var(--color-fg-muted)] hover:text-[var(--color-fg)]")}>
                <input type="radio" name={id} checked={system === one.value} onChange={() => onSystem(one.value)} className="sr-only" />
                {one.title}
              </label>
            ))}
          </fieldset>
        )}
        <pre className="px-3.5 py-3"><code ref={shown} className="select-all whitespace-pre-wrap font-mono text-[12.5px] leading-relaxed text-[var(--color-fg)] [overflow-wrap:anywhere]">{value}</code></pre>
      </div>
      <div className="flex items-center gap-3">
        <button type="button" onClick={() => void start()} className={cn(button.strong, "shrink-0")}>
          {worked ? <Check className="size-3.5" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />} {worked ? "Copied" : action}
        </button>
        <span role="status" className="text-[13px] text-[var(--color-fg-muted)]">{worked === false && BY_HAND}</span>
      </div>
    </div>
  );
}

/** One of several things that go into fields of their own. */
export function FieldToCopy({ name, value }: { name: string; value: string }) {
  const { shown, worked, start } = useCopy(value);
  return (
    <div className="flex items-center gap-3 rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-code-bg)] py-1.5 pl-3.5 pr-1.5">
      <dt className="w-[4.5rem] shrink-0 text-[13px] text-[var(--color-fg-muted)]">{name}</dt>
      <dd className="min-w-0 flex-1">
        <code ref={shown} className="select-all break-all font-mono text-[12.5px] leading-relaxed">{value}</code>
        <span role="status" className="block text-[12.5px] text-[var(--color-fg-muted)] empty:hidden">{worked === false && BY_HAND}</span>
      </dd>
      <dd className="shrink-0">
        <button type="button" onClick={() => void start()} className={button.quiet}>
          {worked ? <Check className="size-3.5 text-[var(--color-ok)]" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
          <span className="sr-only">{worked ? "Copied" : "Copy"}: {name}</span>
        </button>
      </dd>
    </div>
  );
}
