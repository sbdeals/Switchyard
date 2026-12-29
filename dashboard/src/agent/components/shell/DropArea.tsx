"use client";

import { useState, type ReactNode } from "react";
import { Upload } from "lucide-react";
import { cn } from "@/agent/lib/utils";

const now = <T,>(ask: (ok: (value: T) => void, no: (error: unknown) => void) => void) => new Promise<T>(ask);

/** Everything in a folder that fits, however deep. */
async function inside(entry: FileSystemEntry, fits: RegExp): Promise<File[]> {
  if (entry.isFile) return fits.test(entry.name) ? [await now<File>((ok, no) => (entry as FileSystemFileEntry).file(ok, no))] : [];
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  const found: File[] = [];
  // It tells at most a hundred at a time.
  for (let some; (some = await now<FileSystemEntry[]>((ok, no) => reader.readEntries(ok, no))).length;) {
    for (const one of some) found.push(...await inside(one, fits));
  }
  return found;
}

/** What makes a part of the page take files that are dropped on it. A folder brings those in it that fit. */
export function useDrop(fits: RegExp, onFiles: (files: File[]) => void) {
  const [over, setOver] = useState(false);
  const hasFiles = (event: React.DragEvent) => event.dataTransfer.types.includes("Files");
  return {
    over,
    area: {
      onDragOver: (event: React.DragEvent) => { if (hasFiles(event)) { event.preventDefault(); setOver(true); } },
      onDragLeave: (event: React.DragEvent) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false); },
      onDrop: (event: React.DragEvent) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        setOver(false);
        // The list is empty as soon as this waits for something.
        const dropped = [...event.dataTransfer.items].filter(({ kind }) => kind === "file").map((item) => ({ entry: item.webkitGetAsEntry(), file: item.getAsFile() }));
        void Promise.all(dropped.map(({ entry, file }) => (entry?.isDirectory ? inside(entry, fits).catch(() => []) : file ? [file] : [])))
          .then((files) => { if (files.flat().length) onFiles(files.flat()); });
      },
    },
  };
}

/** Where files are dropped. A click or Enter chooses them. */
export function DropArea({ title, line, accept, over, onFiles }: { title: string; line: ReactNode; accept: string; over: boolean; onFiles: (files: File[]) => void }) {
  return (
    <label
      className={cn(
        "flex cursor-pointer items-center gap-4 rounded-xl border border-dashed px-4 py-4 transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-[var(--color-brand)]",
        over ? "border-[var(--color-brand)] bg-[var(--color-brand)]/10" : "border-[var(--color-border-control)] hover:border-[var(--color-brand)] hover:bg-[var(--color-surface-hover)]/50",
      )}
    >
      <Upload className={cn("size-5 shrink-0 transition-colors", over ? "text-[var(--color-brand)]" : "text-[var(--color-fg-muted)]")} aria-hidden="true" />
      <span className="min-w-0">
        <span className="block text-[14px] font-medium">{title}</span>
        <span className="mt-0.5 block text-[13px] leading-relaxed text-[var(--color-fg-muted)]">{line}</span>
      </span>
      <input
        type="file" multiple accept={accept} className="sr-only"
        onChange={(event) => { onFiles([...event.target.files ?? []]); event.target.value = ""; }}
      />
    </label>
  );
}
