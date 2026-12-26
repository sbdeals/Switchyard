"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { FileUp, Save, ShieldCheck, ShieldAlert } from "lucide-react";
import { DownloadJson, heading, muted, panel, primary, secondary } from "@/components/planner-ui";
import {
  FLEET_PRESETS, FleetInputError, analyzeFleet, parseFleet, sampleFleet, type FleetPlan,
} from "@/lib/fleet-mesh";
import { cn } from "@/lib/utils";
import { NodeEditor, PolicyEditor } from "./FleetEditors";
import { Configurations, PolicyCheck } from "./FleetPolicy";
import { FleetTopology } from "./FleetTopology";

const presets = { hybrid: "Hybrid cloud", homelab: "Private homelab", unsafe: "Unsafe example" };
const views = { topology: "Topology", routes: "Routes & grants", policy: "Policy check", output: "Configurations" };
type View = keyof typeof views | "node";
type Props = { scope: string; initialPlan: FleetPlan };
const maxBytes = 128 * 1024;

function parseDocument(text: string) {
  if (text.length > maxBytes || new TextEncoder().encode(text).length > maxBytes) {
    throw new FleetInputError("Use a fleet JSON file up to 128 KiB.");
  }
  return parseFleet(JSON.parse(text));
}

/** Remount on account changes so drafts never cross account boundaries. */
export function FleetStudio(props: Props) {
  return <Studio key={props.scope} {...props} />;
}

function Studio({ scope, initialPlan }: Props) {
  const storageKey = `switchyard:fleet:v1:${scope}`;
  const [draft, setDraft] = useState<FleetPlan | null>(null);
  const [view, setView] = useState<View>("topology");
  const [focus, setFocus] = useState<string | null>(null);
  const [notice, setNotice] = useState("Exploring the hybrid sample.");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [revision, setRevision] = useState(0);
  const workspace = useRef<HTMLDivElement>(null);
  const upload = useRef<HTMLInputElement>(null);
  const importButton = useRef<HTMLButtonElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const plan = draft ?? initialPlan;
  const report = useMemo(() => analyzeFleet(plan), [plan]);
  const selected = plan.nodes.find((node) => node.id === focus)
    ?? plan.nodes.find((node) => node.roles.includes("app")) ?? plan.nodes[0];
  const publicCount = plan.routes.filter((route) => route.public).length;
  const critical = report.findings.filter((issue) => issue.severity === "critical").length;
  const Shield = critical ? ShieldAlert : ShieldCheck;

  useEffect(() => {
    // Only read browser state after hydration. Reject damaged snapshots before display.
    const frame = window.requestAnimationFrame(() => {
      try {
        const snapshot = localStorage.getItem(storageKey);
        if (snapshot === null) return;
        setSaved(true);
        const restored = parseDocument(snapshot);
        setDraft((current) => current ?? restored);
        setNotice("Restored your saved fleet from this browser.");
      } catch {
        setNotice("Browser storage is unavailable or the saved fleet is invalid. Using a sample.");
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [storageKey]);

  function store(clear: boolean) {
    try {
      if (clear) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, JSON.stringify(parseFleet(plan)));
      setSaved(!clear);
      if (clear) saveButton.current?.focus();
      setNotice(clear ? "Removed the saved copy. Your draft remains open." : "Saved the current fleet in this browser.");
    } catch {
      setNotice("Could not update browser storage. Download the fleet JSON to keep a copy.");
    }
  }

  function show(next: View) {
    setView(next);
    window.requestAnimationFrame(() => workspace.current?.focus());
  }

  function replace(next: FleetPlan, message: string, nextView: View) {
    setDraft(next);
    setFocus(null);
    setNotice(message);
    setRevision((value) => value + 1);
    show(nextView);
  }

  async function importFile(file: File) {
    setBusy(true);
    try {
      if (file.size > maxBytes) throw new FleetInputError("Use a fleet JSON file up to 128 KiB.");
      const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      replace(parseDocument(text), "Imported a fleet into the draft.", "topology");
    } catch (error) {
      setNotice(error instanceof FleetInputError ? error.message : "Could not read this fleet. Choose a UTF-8 fleet JSON file.");
      // Some native file pickers leave focus on the document after dismissal.
      if (document.activeElement === document.body) importButton.current?.focus();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-w-0 space-y-4 [overflow-wrap:anywhere]">
      <section className={cn(panel, "space-y-3")} aria-label="Fleet drafts">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className={heading}>Explore a sample</h2>
          <div className="flex flex-wrap gap-2">
            {FLEET_PRESETS.map((preset) => (
              <button key={preset} type="button" className={secondary} disabled={busy}
                onClick={() => replace(sampleFleet(preset), `Loaded sample · ${presets[preset]}`, preset === "unsafe" ? "policy" : "topology")}>
                {presets[preset]}
              </button>
            ))}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 border-t border-[var(--color-border-strong)] pt-3">
          <button type="button" className={primary} ref={saveButton} disabled={busy} onClick={() => store(false)}>
            <Save className="size-4" aria-hidden="true" /> Save in browser
          </button>
          {saved && <button type="button" className={secondary} disabled={busy} onClick={() => store(true)}>Clear saved copy</button>}
          <button type="button" className={secondary} ref={importButton} aria-disabled={busy} onClick={() => { if (!busy) upload.current?.click(); }}>
            <FileUp className="size-4" aria-hidden="true" /> Import JSON
          </button>
          <input type="file" hidden aria-label="Fleet JSON file" accept=".json,application/json" ref={upload}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) void importFile(file);
            }} />
          <DownloadJson filename="fleet.json" value={report.plan} label="Download fleet JSON" />
        </div>
        <p className={muted}>Samples and imports replace the draft. Saving overwrites one local copy. Anyone with access to this browser profile can read it. Never enter secrets.</p>
        <p role="status" className="text-sm">{busy ? "Reading fleet…" : notice}</p>
      </section>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="group" aria-label="Fleet views" className="flex flex-wrap gap-2">
          {Object.entries(views).map(([key, label]) => (
            <button key={key} type="button" className={key === view ? primary : secondary}
              aria-pressed={key === view} onClick={() => show(key as View)}>{label}</button>
          ))}
        </div>
        <p className="flex flex-wrap items-center gap-2 text-sm" role="status">
          <Shield aria-hidden="true" className={cn("size-4", critical ? "text-[var(--color-danger)]" : "text-[var(--color-ok)]")} />
          {publicCount} public · {plan.routes.length - publicCount} private · {critical} critical · {report.findings.length - critical} warnings
        </p>
      </div>
      <div ref={workspace} tabIndex={-1} role="region" aria-label={view === "node" ? "Node editor" : views[view]}
        className="min-w-0 rounded-xl focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--color-brand)]">
        {view === "topology" && <FleetTopology plan={plan} selected={selected} onSelect={setFocus}
          onEdit={(id) => { setFocus(id); show("node"); }} />}
        {view === "node" && <NodeEditor plan={plan} selectedId={focus}
          onChange={(next, id) => {
            setFocus(id);
            setDraft(next);
            setNotice("Inventory updated in the draft.");
            show("topology");
          }} />}
        {view === "routes" && <PolicyEditor key={revision} plan={plan} onChange={(next) => {
          setDraft(next);
          setNotice("Routes and grants updated in the draft.");
        }} />}
        {view === "policy" && <PolicyCheck key={revision} report={report}
          onFix={(next) => replace(next, "Fix applied to the draft. Policy checked again.", "policy")} />}
        {view === "output" && <Configurations configs={report.configs} review={() => show("policy")} />}
      </div>
    </div>
  );
}
