import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ChevronRight, Eye, EyeOff, PhoneCall, PhoneIncoming, PhoneMissed, RefreshCw,
  Search, ShieldCheck, Siren, Trash2, X,
} from "lucide-react";
import { useDialogFocus } from "@/components/use-focus-trap";
import { ApiError } from "@/lib/api-client";
import { studioFetch } from "./request";
import { dispositions, type CallRecord, type Disposition, type Turn } from "@/lib/call-agent/types";
import s from "./Board.module.css";

type Summary = Omit<CallRecord, "transcript">;
type Snapshot = { calls: Summary[]; canEdit: boolean };
const endpoint = "calls";
const sources = { twilio: "Twilio", sip: "SIP", simulator: "Simulator" };
const escalations = {
  emergency: "Emergency", vip: "VIP transfer", frustration: "Caller frustration", "after-hours": "After-hours transfer",
};
const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const needsAttention = (call: Summary) => call.disposition === "New" && (call.missed || !!call.escalation);

function errorMessage(error: unknown) {
  return error instanceof ApiError ? error.message : "Could not reach the call service. Try again.";
}

function PrivacyToggle({ hidden, toggle }: { hidden: boolean; toggle: () => void }) {
  const Icon = hidden ? EyeOff : Eye;
  return (
    <button type="button" className={s.control} aria-pressed={hidden} onClick={toggle}>
      <Icon aria-hidden size={15} /> Hide caller details
    </button>
  );
}

function CallFlags({ call }: { call: Summary }) {
  return (
    <>
      {call.missed && <span className={s.missed}>Missed</span>}
      {call.escalation && <span className={s.urgent}>Escalated · {escalations[call.escalation]}</span>}
    </>
  );
}

export function Board({ orgId, refreshKey, canEdit, onAlerts, onAccessDenied }: {
  orgId: string;
  refreshKey: number;
  canEdit: boolean;
  onAlerts: (count: number) => void;
  onAccessDenied: (message: string) => void;
}) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [source, setSource] = useState("");
  const [disposition, setDisposition] = useState("");
  const [filter, setFilter] = useState<"all" | "missed" | "escalated">("all");
  const [hidden, setHidden] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const refresh = () => setRevision((current) => current + 1);
  const toggle = () => setHidden((current) => !current);

  useEffect(() => {
    const controller = new AbortController();
    let loading = false;
    async function load() {
      if (document.hidden || loading) return;
      loading = true;
      try {
        const response = await studioFetch(orgId, endpoint, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]),
        });
        const next: Snapshot = await response.json();
        if (controller.signal.aborted) return;
        setSnapshot(next);
        setError("");
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.status === 403) {
          onAccessDenied(errorMessage(error));
          return;
        }
        if (error instanceof ApiError && error.status === 401) {
          setSnapshot(null);
          setSelectedId(null);
        }
        setError(errorMessage(error));
      } finally {
        loading = false;
      }
    }
    void load();
    const timer = setInterval(load, 15_000);
    document.addEventListener("visibilitychange", load);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", load);
    };
  }, [orgId, refreshKey, revision, onAccessDenied]);

  const calls = snapshot?.calls ?? [];
  const selected = calls.find((call) => call.id === selectedId);
  const alerts = calls.filter(needsAttention);
  const missed = alerts.filter((call) => call.missed).length;
  const escalated = alerts.filter((call) => call.escalation).length;
  useEffect(() => onAlerts(alerts.length), [alerts.length, onAlerts]);

  const search = query.trim().toLowerCase();
  const visible = calls.filter((call) =>
    (!source || call.source === source) &&
    (!disposition || call.disposition === disposition) &&
    (filter === "all" || (needsAttention(call) && (filter === "missed" ? call.missed : call.escalation))) &&
    call.agentName.toLowerCase().includes(search)
  );
  function show(group: typeof filter) {
    setFilter(group);
    setDisposition("");
    setQuery("");
    setSource("");
  }

  function close() {
    if (!visible.some((call) => call.id === selectedId)) heading.current?.focus();
    setSelectedId(null);
  }

  return (
    <section className={s.board} aria-label="Live call board">
      <header className={s.bar}>
        <div className="mr-auto">
          <h2 ref={heading} tabIndex={-1} className="text-sm font-semibold">Live call board</h2>
          <p className={s.muted}>Updates every 15 seconds</p>
        </div>
        <PrivacyToggle hidden={hidden} toggle={toggle} />
        <button type="button" className={s.control} onClick={refresh}>
          <RefreshCw aria-hidden size={14} /> Refresh
        </button>
      </header>

      {error && <p className={s.urgent} role="alert">{error} {snapshot && "Showing the last loaded calls."}</p>}
      {!snapshot && !error && <p role="status">Loading calls…</p>}
      {snapshot && (
        <>
          <div className={s.bar} role="group" aria-label="Call alerts">
            <button type="button" className={s.control} aria-pressed={filter === "all"} onClick={() => show("all")}>
              <PhoneCall aria-hidden size={15} /> All calls · {calls.length}
            </button>
            <button type="button" className={s.control} aria-pressed={filter === "missed"} onClick={() => show("missed")}>
              <PhoneMissed aria-hidden size={15} className={s.missed} /> New missed · {missed}
            </button>
            <button type="button" className={s.control} aria-pressed={filter === "escalated"} onClick={() => show("escalated")}>
              <Siren aria-hidden size={15} className={s.urgent} /> New escalations · {escalated}
            </button>
          </div>
          <div className={s.bar} role="group" aria-label="Filter calls">
            <label className={s.search}>
              <Search aria-hidden size={15} />
              <input type="search" aria-label="Search by agent" placeholder="Search by agent" autoComplete="off"
                value={query} onChange={(event) => setQuery(event.target.value)} />
            </label>
            <select aria-label="Filter by source" className={s.control} value={source} onChange={(event) => setSource(event.target.value)}>
              <option value="">All sources</option>
              {Object.entries(sources).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
            </select>
            <select aria-label="Filter by disposition" className={s.control} value={disposition} onChange={(event) => setDisposition(event.target.value)}>
              <option value="">All dispositions</option>
              {dispositions.map((status) => <option key={status}>{status}</option>)}
            </select>
          </div>
          <p role="status" className={s.muted}>
            {visible.length} of {calls.length} calls · {alerts.length} new alerts
          </p>
          {!visible.length && (
            <div className={s.empty}>
              <PhoneIncoming size={24} aria-hidden />
              <p className="text-sm font-semibold">{calls.length ? "No matching calls" : "No calls yet"}</p>
              {calls.length ? (
                <button type="button" className={s.control} onClick={() => show("all")}>Clear filters</button>
              ) : <p className={s.muted}>Inbound calls and saved simulations will appear here.</p>}
            </div>
          )}
          <ul>
            {visible.map((call) => {
              const Icon = call.escalation ? Siren : call.missed ? PhoneMissed : PhoneIncoming;
              return (
                <li key={call.id}>
                  <button type="button" className={s.row} onClick={() => setSelectedId(call.id)} aria-haspopup="dialog">
                    <span className={s.identity}>
                      <Icon aria-hidden size={17} className={call.escalation ? s.urgent : call.missed ? s.missed : s.icon} />
                      <span>
                        <strong className="text-sm font-medium">{call.agentName}</strong>
                        <span className={s.muted}>{sources[call.source]} · {call.afterHours ? "After hours" : "Business hours"}</span>
                      </span>
                    </span>
                    <span className="flex flex-col gap-1">
                      {!hidden && call.fields.jobType && <span className="line-clamp-2">{call.fields.jobType}</span>}
                      <CallFlags call={call} />
                    </span>
                    <time className={s.muted} dateTime={call.createdAt}>{date.format(new Date(call.createdAt))}</time>
                    <span className={s.status} data-status={call.disposition}>{call.disposition}</span>
                    <ChevronRight aria-hidden size={16} className={s.chevron} />
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      )}
      {selected && (
        <CallDrawer key={selected.id} orgId={orgId} call={selected} close={close} hidden={hidden} toggle={toggle}
          canEdit={canEdit && !!snapshot?.canEdit}
          onChange={(updated) => {
            setSnapshot((current) => current && {
              ...current,
              calls: updated ? current.calls.map((call) => call.id === selected.id ? updated : call)
                : current.calls.filter((call) => call.id !== selected.id),
            });
            if (!updated) {
              setSelectedId(null);
              heading.current?.focus();
            }
            // Invalidate any pending pre-mutation poll.
            refresh();
          }}
        />
      )}
    </section>
  );
}

function CallDrawer({ orgId, call, close, canEdit, onChange, hidden, toggle }: {
  orgId: string;
  call: Summary;
  close: () => void;
  canEdit: boolean;
  onChange: (next: Summary | null) => void;
  hidden: boolean;
  toggle: () => void;
}) {
  const title = useId();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [draft, setDraft] = useState<Disposition | null>(null);
  const ref = useDialogFocus<HTMLDivElement>(() => { if (!pending) close(); });
  const url = endpoint + "/" + encodeURIComponent(call.id);
  const fields = Object.entries(call.fields);

  async function change(method: "PATCH" | "DELETE") {
    if (pending || !canEdit) return;
    if (method === "PATCH" && (!draft || draft === call.disposition)) return;
    if (method === "DELETE" && !confirm("Permanently delete this call, its captured fields and transcript?")) return;
    setPending(true);
    setSaved(false);
    setError("");
    try {
      const response = await studioFetch(orgId, url, {
        method, signal: AbortSignal.timeout(12_000), headers: { "Content-Type": "application/json" },
        body: method === "PATCH" ? JSON.stringify({ disposition: draft }) : undefined,
      });
      if (method === "DELETE") onChange(null);
      else {
        const { call: updated }: { call: CallRecord } = await response.json();
        onChange(updated);
        setDraft(null);
        setSaved(true);
      }
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setPending(false);
    }
  }

  return createPortal(
    <div className={s.overlay}>
      <div className="absolute inset-0" aria-hidden onClick={() => { if (!pending) close(); }} />
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={title} className={s.drawer}>
        <header className={s.bar}>
          <h2 id={title} className="mr-auto text-base font-semibold">Call details</h2>
          <button className={s.control} type="button" data-autofocus aria-label="Close call details" onClick={close} disabled={pending}>
            <X aria-hidden size={16} />
          </button>
        </header>
        <div>
          <h3 className="text-sm font-semibold">{call.agentName}</h3>
          <p className={s.muted}>{sources[call.source]} · {date.format(new Date(call.createdAt))} · {call.afterHours ? "After hours" : "Business hours"}</p>
          <div className={s.bar}><CallFlags call={call} /></div>
        </div>
        {canEdit ? (
          <div>
            <div className={s.bar} aria-busy={pending}>
              <label htmlFor={title + "-status"}>Disposition</label>
              <select className={s.control} id={title + "-status"} value={draft ?? call.disposition} disabled={pending}
                onChange={(event) => { setSaved(false); setDraft(event.target.value as Disposition); }}>
                {dispositions.map((status) => <option key={status}>{status}</option>)}
              </select>
              <button type="button" className={s.save} aria-disabled={pending || !draft || draft === call.disposition} onClick={() => change("PATCH")}>
                Save disposition
              </button>
            </div>
            {saved && <p role="status" className={s.success}>Disposition saved.</p>}
          </div>
        ) : <p>Disposition · {call.disposition} (read only)</p>}
        {error && <p role="alert" className={s.urgent}>{error}</p>}
        <div className={s.bar}>
          <span className={s.muted}><ShieldCheck aria-hidden size={14} className="inline" /> Sensitive data masked before storage</span>
          <PrivacyToggle hidden={hidden} toggle={toggle} />
        </div>
        {hidden ? <p className={s.muted}>Captured fields and transcript hidden on this screen.</p> : (
          <>
            <section>
              <h3 className="mb-2 text-sm font-semibold">Captured details</h3>
              {fields.length ? (
                <dl className={s.fields}>
                  {fields.map(([key, value]) => (
                    <div key={key}>
                      <dt className={s.muted}>{call.fieldLabels?.[key] ?? key.replace(/([A-Z])/g, " $1").replaceAll("_", " ")}</dt>
                      <dd>{value}</dd>
                    </div>
                  ))}
                </dl>
              ) : <p className={s.muted}>No fields captured.</p>}
            </section>
            <section>
              <h3 className="mb-2 text-sm font-semibold">Transcript</h3>
              <Transcript orgId={orgId} url={url} />
            </section>
          </>
        )}
        {canEdit && (
          <button type="button" className={s.control} disabled={pending} onClick={() => change("DELETE")}>
            <Trash2 aria-hidden className={s.urgent} size={15} /> Delete call
          </button>
        )}
      </div>
    </div>, document.body
  );
}

function Transcript({ orgId, url }: { orgId: string; url: string }) {
  const [turns, setTurns] = useState<Turn[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await studioFetch(orgId, url, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]),
        });
        const { call }: { call: CallRecord } = await response.json();
        if (!controller.signal.aborted) setTurns(call.transcript);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    }
    void load();
    return () => controller.abort();
  }, [orgId, url, retry]);

  if (failed) return (
    <div className={s.bar}>
      <p role="alert">Could not load transcript.</p>
      <button type="button" className={s.control} onClick={() => { setFailed(false); setRetry(retry + 1); }}>Try again</button>
    </div>
  );
  if (!turns) return <p role="status">Loading transcript…</p>;
  if (!turns.length) return <p className={s.muted}>No transcript available.</p>;
  return (
    <ol className={s.transcript}>
      {turns.map(({ text, role }, index) => (
        <li key={index} data-role={role}>
          <strong>{role === "caller" ? "Caller" : "Agent"}</strong>
          <p>{text}</p>
        </li>
      ))}
    </ol>
  );
}
