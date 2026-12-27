"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Copy, Eye, EyeOff, X } from "lucide-react";
import { apiFetch, ApiError } from "@/lib/api-client";
import { secureDashboardOrigin } from "@/lib/device-transport";
import type { DeviceAction } from "@/lib/devices/types";

type TeamAction = { action: "invite"; name: string; role: "operator" | "viewer"; projectId: string; ttlHours: number }
  | { action: "revoke"; id: string };

export async function request<T>(path: "/api/devices" | "/api/team", input?: DeviceAction | TeamAction, signal?: AbortSignal): Promise<T> {
  if (input && !secureDashboardOrigin(window.location.origin)) {
    throw new ApiError("Use HTTPS or a localhost tunnel to manage devices and team access.", 403);
  }
  const res = await apiFetch(path, { method: input ? "POST" : "GET", redirect: "error", cache: "no-store",
    headers: { "Content-Type": "application/json" }, body: input && JSON.stringify(input),
    signal: signal ?? AbortSignal.timeout(15_000) });
  return res.json();
}

export function errorMessage(error: unknown) {
  return error instanceof ApiError ? error.message : "Connection interrupted. Check the current state before trying again.";
}

export function Dialog({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const modal = ref.current!;
    modal.showModal();
    return () => modal.close();
  }, []);
  return <dialog ref={ref} aria-label={title} className="sy-enter m-auto max-h-[90dvh] w-[min(94vw,34rem)] rounded-2xl border border-border-strong bg-bg-elevated p-5 text-fg shadow-2xl backdrop:bg-black/60 sm:p-6"
    onCancel={event => { event.preventDefault(); close(); }}>
    <div className="mb-4 flex items-center justify-between gap-3">
      <h2 className="text-lg font-semibold wrap-anywhere">{title}</h2>
      <button className="sy-button p-2" aria-label="Close" onClick={close}><X size={18} /></button>
    </div>
    {children}
  </dialog>;
}

export function CopyValue({ value, label, privateValue = false }: { value: string; label: string; privateValue?: boolean }) {
  const [show, setShow] = useState(!privateValue);
  const [state, setState] = useState<"copy" | "copied" | "failed">("copy");
  return <div className="my-2">
    <div className="flex items-center gap-1.5 rounded-lg border border-border-strong bg-code-bg p-2">
      <code className="flex-1 select-all px-1 text-sm wrap-anywhere">{show ? value : "•••• •••• •••• ••••"}</code>
      {privateValue && <button type="button" aria-label={(show ? "Hide " : "Show ") + label}
        className="sy-button px-2" onClick={() => setShow(!show)}>{show ? <EyeOff size={16} /> : <Eye size={16} />}</button>}
      <button type="button" aria-label={"Copy " + label} className="sy-button px-2" onClick={async () => {
        try { await navigator.clipboard.writeText(value); setState("copied"); }
        catch { setState("failed"); }
      }}>{state === "copied" ? <Check className="text-ok" size={16} /> : <Copy size={16} />}</button>
    </div>
    <span className={state === "failed" ? "sy-muted" : "sr-only"} role="status">
      {state === "failed" ? "Clipboard unavailable. Select and copy manually." : state === "copied" ? "Copied." : ""}
    </span>
  </div>;
}

type AuditProps = {
  rows: { actor: string; action: string; target: string; at: number }[];
  identify: (id: string) => string;
};

export function AuditTrail(props: AuditProps) {
  return <details className="sy-card mt-5">
    <summary className="text-sm font-medium">Activity history</summary>
    <AuditRows {...props} />
  </details>;
}

export function AuditRows({ rows, identify }: AuditProps) {
  return <>
    <ol className="mt-3 max-h-72 divide-y divide-border overflow-auto text-sm">
      {rows.map((row, index) => <li key={index} className="grid gap-1 py-2 sm:grid-cols-[11rem_1fr]">
        <time className="text-fg-muted">{new Date(row.at).toLocaleString()}</time>
        <span className="wrap-anywhere">{identify(row.actor)} · <strong>{row.action}</strong> · {identify(row.target)}</span>
      </li>)}
    </ol>
    {!rows.length && <p className="sy-muted">No activity yet.</p>}
  </>;
}
