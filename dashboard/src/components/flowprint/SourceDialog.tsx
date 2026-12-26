"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  AlertCircle, ArrowRight, Bike, Database, Download, FileSpreadsheet, Layers,
  Loader2, LockKeyhole, Printer, Upload, X,
} from "lucide-react";
import { ApiError, apiFetch } from "@/lib/api-client";
import { mapCsv, MAX_FILE_BYTES, parseCsvFile, suggestMapping } from "@/lib/flowprint/csv";
import { bikeShop, printShop } from "@/lib/flowprint/demo";
import { count } from "@/lib/flowprint/format";
import { InputError } from "@/lib/flowprint/normalize";
import type { DatabaseOption, EventTable, FlowEvent, FlowSource, Mapping } from "@/lib/flowprint/types";
import { cn } from "@/lib/utils";

interface Props {
  databases: DatabaseOption[];
  onLoad: (source: FlowSource) => void;
  onClose: () => void;
  publicDemo: boolean;
  initialDatabase?: string;
}

const focus = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet";
const select = cn("mt-1.5 block h-10 w-full rounded-lg border border-border-control bg-surface px-2 text-sm text-fg", focus);
const modes = [
  { value: "demo", label: "Examples", icon: Layers },
  { value: "csv", label: "CSV file", icon: FileSpreadsheet },
  { value: "postgres", label: "Postgres", icon: Database },
] as const;

export function SourceDialog({ databases, onLoad, onClose, publicDemo, initialDatabase }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const initial = !publicDemo && databases.find((db) => db.id === initialDatabase);
  const [mode, setMode] = useState<FlowSource["kind"]>(initial ? "postgres" : "demo");

  useLayoutEffect(() => {
    const panel = dialog.current!;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    panel.showModal();
    return () => {
      panel.close();
      document.body.style.overflow = overflow;
    };
  }, []);

  function load(source: FlowSource) {
    // A pending import can finish between Escape and the native close event.
    if (dialog.current?.open) onLoad(source);
  }

  return (
    <dialog ref={dialog} aria-labelledby={title}
      onDragOver={(e) => e.preventDefault()} onDrop={(e) => e.preventDefault()}
      onClose={(e) => { if (!e.currentTarget.open) onClose(); }}
      className="m-auto max-h-[92dvh] w-[min(36rem,94vw)] max-w-none rounded-2xl border border-border-strong bg-bg-elevated p-4 text-sm text-fg shadow-2xl backdrop:bg-black/65 backdrop:backdrop-blur-sm sm:p-6">
      <div className="mb-4 flex items-center justify-between gap-3">
        <h2 id={title} className="text-lg font-semibold tracking-tight">Choose a data source</h2>
        <button type="button" className={cn("grid size-10 shrink-0 place-items-center rounded-lg text-fg-muted hover:bg-surface-hover hover:text-fg", focus)}
          aria-label="Close source picker" onClick={() => dialog.current?.close()}>
          <X size={18} aria-hidden="true" />
        </button>
      </div>
      <div role="group" aria-label="Source type" className="mb-5 flex rounded-xl border border-border-strong bg-bg p-1">
        {modes.map(({ value, label, icon: Icon }) => publicDemo && value === "postgres" ? null : (
          <button key={value} type="button" aria-pressed={mode === value} onClick={() => setMode(value)}
            className={cn("flex min-h-10 flex-1 items-center justify-center gap-1.5 rounded-lg text-xs font-medium sm:text-sm", focus,
              mode === value ? "bg-violet-soft text-violet ring-1 ring-violet/60" : "text-fg-muted hover:bg-surface-hover hover:text-fg")}>
            <Icon size={15} aria-hidden="true" className="max-sm:hidden" /> {label}
          </button>
        ))}
      </div>
      {mode === "demo" && (
        <div className="space-y-3">
          {[
            { source: bikeShop, icon: Bike, description: "See how waiting for parts affects repair times." },
            { source: printShop, icon: Printer, description: "Follow print orders through rounds of changes." },
          ].map(({ source, icon: Icon, description }) => (
            <button type="button" key={source.name} onClick={() => load(source)}
              className={cn("group flex w-full items-center gap-3 rounded-xl border border-border-strong bg-surface p-4 text-left hover:border-violet hover:bg-surface-hover", focus)}>
              <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-teal-soft text-teal">
                <Icon size={21} aria-hidden="true" />
              </span>
              <span className="flex-1">
                <span className="block font-semibold">{source.name}</span>
                <span className="mt-1 block text-xs leading-5 text-fg-muted">{description}</span>
              </span>
              <ArrowRight className="shrink-0 text-fg-muted group-hover:text-violet" size={18} aria-hidden="true" />
            </button>
          ))}
        </div>
      )}
      {mode === "csv" && <CsvSource onLoad={load} />}
      {mode === "postgres" && !publicDemo && (
        <PostgresSource databases={databases} initialDatabase={initial ? initial.id : undefined} onLoad={load} />
      )}
    </dialog>
  );
}

// Export the built-in fixture only. User rows stay in memory and are discarded
// when the picker unmounts, including when the user switches source types.
function downloadSample() {
  const rows = bikeShop.events.map(({ id, stage, at }) =>
    [id, stage, new Date(at).toISOString()].map((value) => `"${value.replaceAll('"', '""')}"`).join(","));
  const url = URL.createObjectURL(new Blob(["repair_id,stage,timestamp\r\n", rows.join("\r\n")], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "flowprint-sample.csv";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function CsvSource({ onLoad }: Pick<Props, "onLoad">) {
  const [file, setFile] = useState<ReturnType<typeof parseCsvFile>>();
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  const [dragging, setDragging] = useState(false);
  const version = useRef(0);
  useEffect(() => () => { version.current++; }, []);

  async function read(files: FileList) {
    const request = ++version.current;
    setReading(true);
    setFile(undefined);
    setError("");
    try {
      if (files.length !== 1) throw new InputError("Choose a single CSV file.");
      if (files[0].size > MAX_FILE_BYTES) throw new InputError("Choose a CSV of 2 MiB or less.");
      const text = await files[0].text();
      if (request === version.current) setFile(parseCsvFile(text));
    } catch (e) {
      if (request === version.current) setError(e instanceof InputError ? e.message : "Could not read this file. Try a UTF-8 CSV.");
    } finally {
      if (request === version.current) setReading(false);
    }
  }

  return (
    <div className="space-y-4">
      <label
        onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => { e.preventDefault(); setDragging(false); void read(e.dataTransfer.files); }}
        className={cn("relative flex flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-border-control px-3 py-5 text-center hover:bg-surface-hover focus-within:outline-2 focus-within:outline-violet", dragging && "border-violet bg-violet-soft")}>
        <input type="file" accept=".csv,text/csv" aria-label="Choose CSV file" className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
          onChange={(e) => {
            if (e.target.files?.length) void read(e.target.files);
            e.target.value = "";
          }} />
        <Upload size={20} className="text-violet" aria-hidden="true" />
        <span className="font-medium" role="status">
          {reading ? "Reading CSV…" : file ? `${count(file.rows.length)} rows · Choose another CSV` : "Drop a CSV here or choose a file"}
        </span>
        <span className="text-xs text-fg-muted">UTF-8 · Up to 2 MiB and 10,000 events</span>
      </label>
      <div className="flex flex-wrap items-center justify-between gap-x-2 text-xs">
        <span className="inline-flex items-center gap-1.5 text-fg-muted"><LockKeyhole size={14} aria-hidden="true" /> Stays in this browser</span>
        <button type="button" onClick={downloadSample} className={cn("inline-flex min-h-9 items-center gap-1.5 rounded text-violet hover:underline", focus)}>
          <Download size={14} aria-hidden="true" /> Download sample CSV
        </button>
      </div>
      {error && <p role="alert" className="text-danger">{error}</p>}
      {file && <MappingForm columns={file.columns} onLoad={onLoad}
        read={(mapping) => ({ kind: "csv", name: "Local CSV", events: mapCsv(file, mapping) })} />}
    </div>
  );
}

async function query<T>(payload: object, signal: AbortSignal): Promise<T> {
  const response = await apiFetch("/api/flowprint", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload), signal, cache: "no-store",
  });
  return response.json();
}

function PostgresSource({ databases, initialDatabase, onLoad }: Omit<Props, "publicDemo" | "onClose">) {
  const [serviceId, setServiceId] = useState(initialDatabase ?? (databases.length === 1 ? databases[0].id : ""));
  const [retry, setRetry] = useState(0);
  if (!databases.length) return (
    <p className="rounded-xl bg-surface p-4 leading-6 text-fg-muted">
      No local Postgres databases found. Add a managed PostgreSQL database in Services, or use a local CSV.
    </p>
  );
  return (
    <div className="space-y-4">
      <p className="text-xs leading-5 text-fg-muted">Read up to 10,000 events from a local database. Flowprint only reads the three columns you choose.</p>
      <label className="block font-medium">Database
        <select value={serviceId} className={select} onChange={(e) => setServiceId(e.target.value)}>
          <option value="" disabled>Choose a database</option>
          {databases.map((db) => <option key={db.id} value={db.id}>{db.name}</option>)}
        </select>
      </label>
      {serviceId && <Catalog key={`${serviceId}:${retry}`} serviceId={serviceId} onLoad={onLoad} onRetry={() => setRetry((n) => n + 1)} />}
    </div>
  );
}

function Catalog({ serviceId, onLoad, onRetry }: Pick<Props, "onLoad"> & { serviceId: string; onRetry: () => void }) {
  const [tables, setTables] = useState<EventTable[]>();
  const [error, setError] = useState<Error>();
  const [index, setIndex] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    query<{ tables: EventTable[] }>({ op: "tables", serviceId }, controller.signal)
      .then(({ tables }) => { if (!controller.signal.aborted) setTables(tables); })
      .catch((e) => { if (!controller.signal.aborted) setError(e); });
    return () => controller.abort();
  }, [serviceId]);

  if (!tables && !error) return <p role="status" className="text-fg-muted">Looking for tables…</p>;
  if (!tables?.length) return (
    <>
      {error ? <ImportError error={error} /> : <p role="status">No eligible tables. Try a local CSV instead.</p>}
      <button type="button" className={cn("min-h-10 text-violet hover:underline", focus)} onClick={onRetry}>Check again</button>
    </>
  );
  const table = index ? tables[Number(index)] : undefined;
  return (
    <>
      <label className="block font-medium">Event table
        <select value={index} className={select} onChange={(e) => setIndex(e.target.value)}>
          <option value="" disabled>Choose a table</option>
          {tables.map(({ schema, table }, i) => <option value={i} key={i}>{schema}.{table}</option>)}
        </select>
      </label>
      {table && <MappingForm key={index} columns={table.columns} onLoad={onLoad}
        read={async (mapping, signal) => {
          const { events } = await query<{ events: FlowEvent[] }>({
            op: "events", serviceId, schema: table.schema, table: table.table, mapping,
          }, signal);
          return { kind: "postgres", name: `${table.schema}.${table.table}`, events };
        }} />}
    </>
  );
}

function ImportError({ error }: { error: unknown }) {
  return (
    <div role="alert" className="flex items-start gap-2 rounded-lg bg-danger-soft p-3 text-xs leading-5 text-danger">
      <AlertCircle size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
      <p>
        {error instanceof InputError || error instanceof ApiError ? error.message : "Could not read events. Check the source and try again."}
        {error instanceof ApiError && error.status === 401 && (
          <a href="/login?next=/flowprint" target="_blank" rel="noopener noreferrer" className="ml-1 underline">Sign in in a new tab</a>
        )}
      </p>
    </div>
  );
}

const fields = [
  ["id", "Case ID", "An order or job number shared by its events."],
  ["stage", "Stage", "A public label such as Packed. Avoid personal data."],
  ["at", "Timestamp", "Use ISO dates. Times without a zone use UTC."],
] as const;

type Import = Pick<FlowSource, "name" | "kind" | "events">;

function MappingForm({ columns, read, onLoad }: Pick<Props, "onLoad"> & {
  columns: string[];
  read: (mapping: Mapping, signal: AbortSignal) => Import | Promise<Import>;
}) {
  const [mapping, setMapping] = useState(() => suggestMapping(columns));
  const [error, setError] = useState<Error>();
  const [loading, setLoading] = useState(false);
  const request = useRef<AbortController | null>(null);
  const id = useId();
  // Changing source, database or table unmounts this form. Synchronously
  // invalidate in-flight results before they can replace the next selection.
  useLayoutEffect(() => () => request.current?.abort(), []);
  const valid = Object.values(mapping).every(Boolean) && new Set(Object.values(mapping)).size === 3;

  async function submit() {
    if (loading || !valid) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError(undefined);
    try {
      const data = await read(mapping, controller.signal);
      if (!controller.signal.aborted) onLoad({ ...data, targetHours: 48, noun: "cases" });
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e : new Error());
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  return (
    <form className="space-y-4 border-t border-border-strong pt-4" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <p className="text-xs leading-5 text-fg-muted">Choose three different columns. Case IDs are replaced with numbered aliases.</p>
      {fields.map(([key, label, hint]) => (
        <div key={key} className="grid gap-1 sm:grid-cols-2 sm:items-center sm:gap-4">
          <div>
            <label className="font-medium" htmlFor={id + key}>{label}</label>
            <p id={id + key + "-hint"} className="mt-0.5 text-xs leading-5 text-fg-muted">{hint}</p>
          </div>
          <select id={id + key} className={select} required disabled={loading} value={mapping[key]} aria-describedby={id + key + "-hint"}
            onChange={(e) => { setMapping({ ...mapping, [key]: e.target.value }); setError(undefined); }}>
            <option value="" disabled>Choose a column</option>
            {columns.map((column) => <option key={column} value={column}>{column}</option>)}
          </select>
        </div>
      ))}
      {Object.values(mapping).every(Boolean) && !valid && (
        <p role="alert" className="text-xs text-warn">Each field needs a different column.</p>
      )}
      {error && <ImportError error={error} />}
      <button type="submit" disabled={loading || !valid}
        className={cn("flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-brand-strong px-4 font-medium text-white hover:bg-brand-deep disabled:cursor-not-allowed disabled:opacity-60", focus)}>
        {loading && <Loader2 size={16} aria-hidden="true" className="motion-safe:animate-spin" />}
        {loading ? "Reading events…" : "Map journeys"}
        {!loading && <ArrowRight aria-hidden="true" size={16} />}
      </button>
    </form>
  );
}
