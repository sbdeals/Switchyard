import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRight, AudioLines, Bot, ChevronRight, ListPlus, Moon, RotateCcw, Send,
  ShieldCheck, Sun, TriangleAlert, UserRound,
} from "lucide-react";

import { ApiError } from "@/lib/api-client";
import { studioFetch } from "./request";
import { examples } from "@/lib/call-agent/presets";
import { redactCall } from "@/lib/call-agent/redact";
import { simulate } from "@/lib/call-agent/simulator";
import {
  MAX_UTTERANCES, MAX_UTTERANCE_LENGTH,
  type CallAgent, type CallRecord, type FlowNodeId, type SimulationInput,
} from "@/lib/call-agent/types";
import styles from "./Simulator.module.css";

interface SimulatorProps {
  orgId: string;
  agent: CallAgent;
  canEdit: boolean;
  onNode: (node: FlowNodeId) => void;
  onSaved: (call: CallRecord) => void;
  onViewBoard: () => void;
}

const escalationLabels = {
  emergency: "Emergency keyword",
  frustration: "Caller frustration",
  vip: "VIP caller",
  "after-hours": "After-hours transfer",
};

export function Simulator({ orgId, agent, canEdit, onNode, onSaved, onViewBoard }: SimulatorProps) {
  const [afterHours, setAfterHours] = useState(false);
  const [masked, setMasked] = useState(true);
  const [utterances, setUtterances] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<SimulationInput | null>(null);
  const [error, setError] = useState("");
  const log = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLInputElement>(null);

  // Replay edits against the same caller messages. Only Save contacts the server.
  const result = useMemo(() => {
    const run = simulate({ agent, afterHours, utterances });
    return masked ? redactCall(run) : run;
  }, [agent, afterHours, masked, utterances]);
  const atLimit = utterances.length >= MAX_UTTERANCES;
  const suggestions = examples[agent.preset].filter((text) => !utterances.includes(text));
  const fields = Object.entries(result.fields);
  const isSaved = saved?.agent === agent && saved.utterances === utterances && saved.afterHours === afterHours;

  useEffect(() => {
    onNode(result.activeNode);
  }, [onNode, result.activeNode]);

  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [utterances, afterHours]);

  function send(text: string) {
    if (!text.trim() || saving || atLimit) return;
    setUtterances([...utterances, text.trim()]);
    setError("");
    composer.current?.focus();
  }

  function reset() {
    setUtterances([]);
    setDraft("");
    setMasked(true);
    setError("");
    setSaved(null);
  }

  async function save() {
    if (saving) return;
    const input = { agent, afterHours, utterances };
    setSaving(true);
    setError("");
    try {
      const response = await studioFetch(orgId, "calls", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      const { call }: { call: CallRecord } = await response.json();
      setSaved(input);
      onSaved(call);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : "Could not save this call. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className={styles.panel} aria-label="Call simulator">
      <header className="flex min-h-[54px] items-center justify-between border-b border-border-strong px-[18px]">
        <h2 id="simulator-title" tabIndex={-1} className="flex items-center gap-2 text-sm font-semibold">
          <AudioLines size={17} className="text-teal" aria-hidden /> Call simulator
        </h2>
        <button type="button" className={styles.reset} onClick={reset} disabled={saving}>
          <RotateCcw size={13} aria-hidden /> Reset
        </button>
      </header>
      <div className="flex flex-col gap-4 p-[18px]">
        <p className="text-xs leading-5 text-fg-muted">
          Test your draft with sample details. Messages stay in this tab until you save the call.
        </p>
        <div className={styles.hours} role="group" aria-label="Simulated call time">
          <button type="button" aria-pressed={!afterHours} disabled={saving} onClick={() => setAfterHours(false)}>
            <Sun size={14} aria-hidden /> Business hours
          </button>
          <button type="button" aria-pressed={afterHours} disabled={saving} onClick={() => setAfterHours(true)}>
            <Moon size={14} aria-hidden /> After hours
          </button>
        </div>
        <div ref={log} role="log" aria-label="Simulated transcript" className={styles.thread} tabIndex={0}>
          {result.transcript.map(({ role, text }, index) => (
            <div key={index} className={styles[role]}>
              {role === "agent" ? <Bot size={17} aria-hidden /> : <UserRound size={17} aria-hidden />}
              <p><span className="sr-only">{role === "agent" ? "Agent" : "Caller"}: </span>{text}</p>
            </div>
          ))}
        </div>
        {atLimit ? (
          <p role="status" className="text-fg-muted">Call limit reached. Reset to start a new call.</p>
        ) : (
          <>
            {suggestions.length > 0 && (
              <div className="grid gap-1.5">
                <h3 className="mb-0.5 text-xs font-medium text-fg-muted">Try a caller message</h3>
                {suggestions.map((text) => (
                  <button type="button" className={styles.example} key={text} onClick={() => send(text)} disabled={saving}>
                    {text} <ChevronRight size={14} className="shrink-0" aria-hidden />
                  </button>
                ))}
              </div>
            )}
            <form className={styles.composer} onSubmit={(event) => {
              event.preventDefault();
              send(draft);
              setDraft("");
            }}>
              <input
                ref={composer}
                aria-label="Caller message"
                placeholder="Type as the caller…"
                autoComplete="off"
                spellCheck={false}
                maxLength={MAX_UTTERANCE_LENGTH}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                disabled={saving}
              />
              <button type="submit" disabled={saving || !draft.trim()} aria-label="Send caller message">
                <Send size={15} aria-hidden />
              </button>
            </form>
          </>
        )}
        <div className="border-t border-border-strong pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold">Captured fields <span className="text-fg-muted">({fields.length})</span></h3>
            <label className="flex min-h-7 cursor-pointer items-center gap-1.5 text-xs text-fg-muted">
              <input
                type="checkbox" checked={masked} className="accent-brand-strong"
                onChange={(event) => setMasked(event.target.checked)}
              />
              Mask personal details
            </label>
          </div>
          <div role="status" className="mt-1 text-xs">
            {result.escalation && (
              <p className="mb-2 flex items-center gap-1.5 text-warn">
                <TriangleAlert size={14} aria-hidden /> Escalated · {escalationLabels[result.escalation]}
              </p>
            )}
            {result.missed && <p className="mb-2 text-warn">Missed call · Voicemail</p>}
            {fields.length > 0 ? (
              <dl className={styles.fields}>
                {fields.map(([key, value]) => (
                  <div key={key}>
                    <dt>{agent.fields.find((field) => field.key === key)?.label || key}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
            ) : <p className="text-fg-muted">Caller details will appear here.</p>}
          </div>
        </div>
        <div className="grid gap-2 text-xs">
          {error && <p role="alert" className="text-danger">{error}</p>}
          {canEdit && (
            <button
              type="button" className={styles.save} onClick={isSaved ? onViewBoard : save}
              disabled={!utterances.length} aria-disabled={saving || !utterances.length} aria-busy={saving}
            >
              {isSaved ? <>Saved · View on board <ArrowRight size={14} aria-hidden /></> : (
                <><ListPlus size={16} aria-hidden /> {saving ? "Saving…" : "Save call to board"}</>
              )}
            </button>
          )}
          <p className="flex items-center justify-center gap-1.5 text-fg-muted">
            <ShieldCheck size={14} className="shrink-0 text-teal" aria-hidden />
            {canEdit ? "Detected personal details are masked before saving." : "Only admins and owners can save calls."}
          </p>
        </div>
      </div>
    </section>
  );
}
