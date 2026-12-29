"use client";

import dynamic from "next/dynamic";
import { useId, useRef } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useDialogFocus } from "@/agent/components/use-focus-trap";

const LiveTerminal = dynamic(() => import("./LiveTerminal").then((module) => module.LiveTerminal), { ssr: false });

/** A big window with a live terminal. Closing it leaves the program running. */
export function TerminalRoom({ title, line, place, whenDone, onClose }: { title: string; line: string; place: Record<string, unknown>; whenDone?: string; onClose: () => void }) {
  const id = useId();
  const close = useRef<HTMLButtonElement>(null);
  const panel = useDialogFocus<HTMLDivElement>(onClose);
  return createPortal(
    <div className="agent-theme fixed inset-0 z-[100] flex items-center justify-center sm:p-6">
      <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={onClose} />
      <div
        ref={panel} role="dialog" aria-modal="true" aria-labelledby={id}
        className="relative flex h-full w-full max-w-6xl flex-col overflow-hidden border-white/15 bg-[#07070b] shadow-[0_40px_120px_-30px_var(--color-brand)] sm:h-[min(46rem,100%)] sm:rounded-2xl sm:border"
      >
        <div className="flex items-center gap-3 border-b border-white/10 bg-[#0d0d14] px-4 py-2.5">
          <div className="min-w-0 flex-1">
            <h2 id={id} className="truncate text-sm font-medium text-white">{title}</h2>
            <p className="truncate text-xs text-[#a3a3b8]">{line}</p>
          </div>
          <button ref={close} type="button" aria-label="Close this window" onClick={onClose} className="grid size-9 place-items-center rounded-lg text-[#b9b9ca] hover:bg-white/10 hover:text-white"><X className="size-4" aria-hidden="true" /></button>
        </div>
        <div className="min-h-0 flex-1"><LiveTerminal place={place} label={title} whenDone={whenDone} leaveTo={() => close.current} /></div>
      </div>
    </div>,
    document.body,
  );
}
