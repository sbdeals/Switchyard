"use client";

import { useState } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import type { Memory, MemoryState } from "@/agent/lib/assistant/types";
import { api, problemText } from "@/agent/components/shell/api";
import { useDraft } from "@/agent/components/shell/draft";
import { button, field, Group, PanelBody, Problem, Waiting } from "@/agent/components/shell/panel-ui";
import { useLoad } from "@/agent/components/shell/use-load";

const PATH = "/api/agent/assistant/memory";
const pathOf = ({ id }: Memory) => `${PATH}/${encodeURIComponent(id)}`;
/** New words for a memory, not saved yet. `at`: its place in the list. */
interface Edit { memory: Memory; at: number; text: string }
const NONE: readonly Edit[] = [];
const GROUPS: { kind: Memory["kind"]; title: string; add: string; empty: string }[] = [
  { kind: "owner", title: "About you", add: "I open the shop at nine", empty: "No personal notes saved." },
  { kind: "notes", title: "About what runs here", add: "The shop's page is the most important one", empty: "No app notes saved." },
];

/** Everything it carries from one conversation to the next: all of it can be read, changed and forgotten. */
export function MemoryPanel({ name, conversationId = null }: { name: string; conversationId?: string | null }) {
  const { data, problem, load, setData } = useLoad<MemoryState>(PATH, {
    again: (event) => event.type === "settings" && event.area === "memory",
  });
  const [failed, setFailed] = useState("");
  const [clearing, setClearing] = useState(false);
  const [busy, once] = useOnce();
  const [edits, setEdits] = useDraft("memories", NONE);
  const write = ({ text, ...edit }: Omit<Edit, "text"> & { text: string | null }) => setEdits((all) => [
    ...all.filter(({ memory }) => memory.id !== edit.memory.id), ...(text === null ? [] : [{ ...edit, text }]),
  ]);
  /** Says whether it worked. If not, what the owner typed has to stay. */
  const change = async (work: () => Promise<MemoryState>): Promise<boolean> => {
    setFailed("");
    try {
      setData(await work());
      return true;
    } catch (error) {
      setFailed(problemText(error));
      void load();
      return false;
    }
  };
  return (
    <PanelBody title={`What ${name} remembers`} line="With memory on, Switchyard sends notes you save here to the model you choose, including cloud providers. Owners and admins can review saved notes.">
      <Problem text={failed || problem} />
      {data && (
        <div className="grid gap-2 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex items-center gap-2">
              <input type="checkbox" role="switch" checked={data.enabled} disabled={busy} onChange={(event) => {
                const enabled = event.target.checked;
                void once(() => change(() => api(PATH, { method: "PATCH", body: { enabled } })));
              }} />
              Use saved notes across conversations
            </label>
            {data.memories.length > 0 && !clearing && (
              <button type="button" onClick={() => setClearing(true)} className={button.danger}>Delete all notes</button>
            )}
          </div>
          {!data.enabled && <p className="text-[var(--color-fg-muted)]">Memory is off. You can still review or delete saved notes.</p>}
          {data.enabled && <p className="text-[var(--color-fg-muted)]">{conversationId
            ? "New notes are linked to this conversation. Deleting the conversation deletes them unless you choose to keep them."
            : "New notes saved here are independent of any conversation. You can delete them here."}</p>}
          {data.memories.some(({ pending }) => pending) && <p role="status">To share an earlier note with the model, turn on memory, review the note and save it.</p>}
          {clearing && (
            <div className="grid gap-2 rounded-xl bg-[var(--color-danger-soft)] p-3">
              <p>Delete all saved notes, including notes awaiting review? Existing conversations and backups stay unchanged.</p>
              <div className="flex flex-wrap gap-2">
                <button type="button" disabled={busy} className={button.danger} onClick={() => void once(async () => {
                  if (await change(() => api(PATH, { method: "DELETE", body: { clearAll: true } }))) {
                    setEdits(NONE);
                    setClearing(false);
                  }
                })}>Delete permanently</button>
                <button type="button" disabled={busy} className={button.quiet} onClick={() => setClearing(false)}>Cancel</button>
              </div>
            </div>
          )}
        </div>
      )}
      {!data && !problem ? <Waiting /> : data && (data.enabled || data.memories.length > 0) && GROUPS.map(({ kind, title, add, empty }) => {
        const there = data.memories.filter((memory) => memory.kind === kind);
        const isGone = ({ id }: Memory) => !there.some((memory) => memory.id === id);
        const lines = edits.filter(({ memory }) => data.enabled && !memory.conversationId && memory.kind === kind && isGone(memory)).reduce((list, { memory, at }) => list.toSpliced(at, 0, memory), there);
        const addOne = (text: string) => change(() => api(PATH, { body: { kind, text, ...(conversationId && { conversationId }) } }));
        return (
          <Group key={kind} title={title}>
            <ul className="grid gap-1.5">
              {lines.map((memory, at) => (
                <MemoryLine
                  key={memory.id}
                  memory={memory}
                  enabled={data.enabled}
                  note={isGone(memory) ? "This note changed or was removed. Save adds your draft as a new note." : ""}
                  text={data.enabled ? edits.find((edit) => edit.memory.id === memory.id)?.text ?? null : null}
                  onText={(text) => write({ memory, at, text })}
                  onSave={(text) => (isGone(memory) ? addOne(text) : change(() => api(pathOf(memory), { method: "PATCH", body: { text } })))}
                  onForget={() => change(() => api(pathOf(memory), { method: "DELETE" }))}
                />
              ))}
              {!lines.length && <li className="py-1 text-[13.5px] text-[var(--color-fg-subtle)]">{empty}</li>}
            </ul>
            {data.enabled && <AddMemory kind={kind} placeholder={add} onAdd={addOne} />}
          </Group>
        );
      })}
    </PanelBody>
  );
}

/** Does something once, however often it is pressed. */
function useOnce(): [boolean, (work: () => Promise<unknown>) => Promise<void>] {
  const [busy, setBusy] = useState(false);
  return [busy, async (work) => {
    if (busy) return;
    setBusy(true);
    await work();
    setBusy(false);
  }];
}

/** `text`: the new words, as long as somebody is changing it. */
function MemoryLine({ memory, enabled, note, text, onText, onSave, onForget }: {
  memory: Memory; enabled: boolean; note: string; text: string | null; onText: (text: string | null) => void; onSave: (text: string) => Promise<boolean>; onForget: () => Promise<boolean>;
}) {
  const [busy, once] = useOnce();
  if (text !== null) {
    return (
      <li>
        <form className="grid gap-2" onSubmit={(event) => { event.preventDefault(); if (text.trim()) void once(async () => { if (await onSave(text.trim())) onText(null); }); }}>
          <textarea
            autoFocus rows={2} aria-label="What it should remember" value={text} readOnly={busy} data-escape-handled
            onChange={(event) => onText(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape" && !busy) onText(null); }} className={field}
          />
          {note && <p role="status" className="text-[13px] text-[var(--color-fg-muted)]">{note}</p>}
          <div className="flex gap-2">
            <button type="submit" disabled={busy || !text.trim()} className={button.strong}>Save</button>
            <button type="button" disabled={busy} onClick={() => onText(null)} className={button.quiet}>Cancel</button>
          </div>
        </form>
      </li>
    );
  }
  return (
    <li className="group flex items-start gap-2 rounded-xl border border-[var(--color-rule)] bg-[var(--color-surface)]/60 py-2.5 pl-3.5 pr-2 text-[14px] leading-snug">
      <p className="min-w-0 flex-1 whitespace-pre-wrap break-words py-0.5">
        {memory.text}
        {memory.pending && <span className="block text-xs text-[var(--color-fg-muted)]">Awaiting review</span>}
      </p>
      <div className="flex shrink-0">
        {enabled && <button type="button" title={memory.pending ? "Review" : "Change"} onClick={() => onText(memory.text)} className={button.quiet}><Pencil className="size-3.5" aria-hidden="true" />{memory.pending ? "Review" : <span className="sr-only">Change</span>}</button>}
        <button type="button" title="Forget" disabled={busy} onClick={() => void once(onForget)} className={button.danger}><Trash2 className="size-3.5" aria-hidden="true" /><span className="sr-only">Forget</span></button>
      </div>
    </li>
  );
}

function AddMemory({ kind, placeholder, onAdd }: { kind: Memory["kind"]; placeholder: string; onAdd: (text: string) => Promise<boolean> }) {
  const [text, setText] = useDraft(`new memory: ${kind}`, "");
  const [busy, once] = useOnce();
  return (
    <form className="mt-2 flex gap-2" onSubmit={(event) => { event.preventDefault(); if (text.trim()) void once(async () => { if (await onAdd(text.trim())) setText(""); }); }}>
      <input aria-label="Something to remember" placeholder={`For example: ${placeholder}`} value={text} readOnly={busy} onChange={(event) => setText(event.target.value)} className={field} />
      <button type="submit" disabled={busy || !text.trim()} className={button.plain}><Plus className="size-4" aria-hidden="true" /> Add</button>
    </form>
  );
}
