"use client";

import { useEffect, useState } from "react";
import { FileText, Image as Photo, LoaderCircle, Paperclip, RotateCcw, X } from "lucide-react";
import { filingWish, isPicture, withFiles, wordsAndFiles } from "@/agent/lib/assistant/added-line";
import type { AssistantInfo } from "@/agent/lib/assistant/types";
import type { ConversationSource } from "@/agent/lib/core/types";
import { api } from "@/agent/components/shell/api";
import { useDraft } from "@/agent/components/shell/draft";
import { useDrop } from "@/agent/components/shell/DropArea";
import { Linked } from "@/agent/components/shell/Linked";
import { button, Problem } from "@/agent/components/shell/panel-ui";
import { sender, useSending, type Sender } from "@/agent/components/shell/send-files";
import { cn } from "@/agent/lib/utils";

/** `papers`: there is a place where it can be filed. */
interface Added { name: string; papers: boolean }
/** More than that is a folder, and a folder is better opened than carried. */
const MOST = 20;

/** The files for the next message. They go up as soon as they are chosen, and into the message when it is sent. */
export function useAttach(say: (text: string, source: ConversationSource) => Promise<boolean>) {
  const [kept, keep] = useDraft<Sender<Added> | null>("files", null);
  const [files] = useState(() => kept ?? sender((file, signal) => api<Added>(`/api/agent/conversations/files?${new URLSearchParams({ name: file.name })}`, { body: file, signal })));
  useEffect(() => keep(files), [files, keep]);
  const all = useSending(files);
  const [problem, setProblem] = useState("");

  const add = (chosen: File[]) => {
    const fits = files.now().length + chosen.length <= MOST;
    setProblem(fits ? "" : `A message takes ${MOST} files at most. A whole folder can be opened beside the conversation, under Computer.`);
    if (fits) files.add(chosen);
  };
  const { over, area } = useDrop(/^[^.]/, add);
  return {
    all, problem, over, add, again: files.again, forget: files.forget,
    /** None is missing any more. */
    ready: all.every(({ state }) => state === "done"),
    area: {
      ...area,
      onPaste: (event: React.ClipboardEvent) => {
        const { files: pasted, types } = event.clipboardData;
        // Something copied out of a text can bring a picture of itself. Then the words are meant.
        if (!pasted.length || types.includes("text/plain")) return;
        event.preventDefault();
        add([...pasted]);
      },
    },
    async send(words: string, source: ConversationSource) {
      const there = files.now().flatMap(({ id, result }) => (result ? [{ id, name: result.name }] : []));
      if (!await say(withFiles(words, there.map(({ name }) => name)), source)) return false;
      files.forget(...there.map(({ id }) => id));
      return true;
    },
  };
}
type Files = ReturnType<typeof useAttach>;

export function AddFiles({ onFiles }: { onFiles: Files["add"] }) {
  return (
    <label title="Add files" className="relative -ml-2 grid size-10 shrink-0 cursor-pointer place-items-center rounded-xl text-[var(--color-fg-muted)] transition-colors hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-fg)] has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[var(--color-brand)]">
      <Paperclip className="size-[18px]" aria-hidden="true" />
      <input type="file" multiple aria-label="Add files" className="sr-only" onChange={(event) => { onFiles([...event.target.files ?? []]); event.target.value = ""; }} />
    </label>
  );
}

const chip = "inline-flex min-w-0 max-w-full items-center gap-2 rounded-xl border py-1 pl-2.5 text-[13px]";

function Kind({ name, wrong }: { name: string; wrong?: boolean }) {
  const [Icon, label] = isPicture(name) ? [Photo, "Picture"] : [FileText, "File"];
  return <Icon className={cn("size-4 shrink-0", wrong ? "text-[var(--color-danger)]" : "text-[var(--color-fg-muted)]")} aria-label={label} />;
}

/** What goes with the next message, above its words. `offer`: nothing is typed, so here is something to say about it. */
export function Attached({ files: { all, problem, ready, again, forget }, brain, offer, onSay }: {
  files: Files; brain: AssistantInfo["brain"] | undefined; offer: boolean; onSay: (words: string) => void;
}) {
  if (!all.length && !problem) return null;
  const several = all.length > 1, failed = all.filter(({ state }) => state === "failed").length;
  const ideas = [
    ...all.every(({ result }) => result?.papers) ? [filingWish(several)] : [],
    several ? "What are these about?" : "What is this about?",
  ];
  return (
    <div className="-ml-2 grid min-w-0 basis-full grid-cols-1 gap-2 pb-1">
      <Problem text={problem} />
      {all.length > 0 && (
        <ul aria-label="Files for this message" className="flex flex-wrap gap-1.5">
          {all.map(({ id, file: { name, size }, state, problem: wrong }) => (
            <li key={id} className={cn(chip, "pr-1", wrong ? "border-[var(--color-danger)]/50" : "border-[var(--color-border-strong)]")}>
              {state === "waiting" || state === "going" ? <LoaderCircle className="size-4 shrink-0 animate-spin text-[var(--color-brand)]" aria-hidden="true" />
                : <Kind name={name} wrong={!!wrong} />}
              <span className="min-w-0 py-0.5">
                <span className="block max-w-[15rem] truncate" title={name}>{name}</span>
                {wrong && <span role="alert" className="block text-[12.5px] text-[var(--color-danger)]">{wrong}</span>}
              </span>
              <span className="flex shrink-0">
                {wrong && size > 0 && <button type="button" onClick={() => again(id)} title="Try again" className={cn(button.quiet, "px-1.5")}><RotateCcw className="size-3.5" aria-hidden="true" /><span className="sr-only">Try {name} again</span></button>}
                <button type="button" onClick={() => forget(id)} title="Leave it out" className={cn(button.quiet, "px-1.5")}><X className="size-3.5" aria-hidden="true" /><span className="sr-only">Leave {name} out</span></button>
              </span>
            </li>
          ))}
        </ul>
      )}
      {/* It would only see the name of the file, and a small one makes up the rest. */}
      {brain?.blind && all.some(({ file, state }) => state !== "failed" && isPicture(file.name)) && (
        <p role="status" className="text-[13px] text-[var(--color-fg-muted)]"><Linked text={`${brain.label} can’t look at pictures. You can choose one that can under Brain.`} /></p>
      )}
      {failed > 0 && !offer && <p role="status" className="text-[13px] text-[var(--color-fg-muted)]">Your message waits for {failed > 1 ? "these files" : "this file"}. Leave {failed > 1 ? "them" : "it"} out with the cross, and it can go.</p>}
      {all.length > 0 && ready && offer && (
        <div className="flex flex-wrap gap-1.5">
          {ideas.map((idea) => <button key={idea} type="button" onClick={() => onSay(idea)} className="rounded-xl bg-[var(--color-surface-hover)] px-3 py-1.5 text-[13.5px] transition-colors hover:text-[var(--color-brand)]">{idea}</button>)}
        </div>
      )}
    </div>
  );
}

/** Over the conversation, while somebody holds files above the page. */
export function DropHere({ name }: { name: string }) {
  return (
    <div className="pointer-events-none absolute inset-3 z-[5] grid place-items-center rounded-3xl border-2 border-dashed border-[var(--color-brand)] bg-[var(--color-bg)]/95">
      <p className="px-6 text-center">
        <Paperclip className="mx-auto size-7 text-[var(--color-brand)]" aria-hidden="true" />
        <span className="display mt-3 block text-[22px]">Drop it here</span>
        <span className="mt-1 block text-[14px] text-[var(--color-fg-muted)]">Then say what {name} should do with it.</span>
      </p>
    </div>
  );
}

/** What the owner said, with the files that came with it. */
export function OwnWords({ text }: { text: string }) {
  const { words, files } = wordsAndFiles(text);
  return (
    <>
      {words}
      {files.length > 0 && (
        <span className={cn("flex flex-wrap gap-1.5", words && "mt-2")}>
          {files.map((name) => (
            <span key={name} title={name} className={cn(chip, "border-[var(--color-mine-border)] bg-[var(--color-bg)]/40 pr-2.5")}>
              <Kind name={name} />
              <span className="truncate">{name}</span>
            </span>
          ))}
        </span>
      )}
    </>
  );
}
