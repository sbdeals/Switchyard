"use client";

import { useId, useState } from "react";
import { ApiError, apiFetch } from "@/lib/api-client";
import type { Service } from "@/lib/dokploy";
import { previewLabel, type EnvironmentPreview } from "@/lib/environment-preview";
import { refreshWorkspace } from "@/lib/workspace-refresh";
import { useDialogFocus } from "./use-focus-trap";

interface PreviewProps {
  projectId: string;
  environmentId: string;
  name: string;
  preview: EnvironmentPreview;
  services: Pick<Service, "name" | "id">[];
}

function PreviewActions({ projectId, environmentId, name, preview, services, onClose }: PreviewProps & { onClose?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const status = previewLabel(preview);

  async function tearDown() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await apiFetch("/api/environments/preview", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId, environmentId, name, createdAt: preview.createdAt, serviceIds: services.map((s) => s.id),
        }),
      });
      onClose?.();
    } catch (error) {
      setError(error instanceof ApiError ? error.message : "Teardown interrupted. Refresh Projects to check the result.");
    } finally {
      void refreshWorkspace({ volumes: true });
      setBusy(false);
    }
  }

  return (
    <div className="mt-1 space-y-2 rounded-lg border border-[var(--color-border)] p-2 text-xs text-[var(--color-fg-muted)]">
      <p>{preview.expiresAt ? (
        <>{status === "Expired" ? "Expired" : "Expires"} <time dateTime={preview.expiresAt}>{new Date(preview.expiresAt).toLocaleString()}</time></>
      ) : "No expiry"}</p>
      <p className="break-words">
        Teardown permanently deletes <strong>{name}</strong>
        {services.length > 0 && ` and its services (${services.map((s) => s.name).join(", ")})`}. Named volumes may persist.
      </p>
      <div className="flex gap-2">
        {onClose && <button data-autofocus type="button" onClick={onClose}
          className="rounded-md border border-[var(--color-border-control)] px-2 py-1 hover:bg-[var(--color-surface-hover)]">Close</button>}
        <button type="button" onClick={tearDown} disabled={busy}
          aria-label={`Tear down preview ${name}`}
          className="rounded-md border border-[var(--color-border-control)] px-2 py-1 text-[var(--color-danger)] hover:bg-[var(--color-surface-hover)] disabled:opacity-50">
          {busy ? "Tearing down…" : "Tear down preview"}
        </button>
      </div>
      {error && <p role="alert" className="text-[var(--color-danger)]">{error}</p>}
    </div>
  );
}

export function EnvironmentPreviewBadge(props: PreviewProps) {
  const status = previewLabel(props.preview);
  return (
    <details className="ml-5 min-w-0 basis-full text-xs text-[var(--color-fg-muted)]">
      <summary className="cursor-pointer truncate" title={`Preview details and teardown for ${props.name}`}>
        <span className={`inline-block rounded-full bg-[var(--color-surface-hover)] px-2 py-0.5 font-medium ${status === "Expired" ? "text-[var(--color-warn)]" : "text-[var(--color-brand)]"}`}>
          {status}
        </span>
        {props.preview.label && ` · ${props.preview.label}`}
      </summary>
      <PreviewActions {...props} />
    </details>
  );
}

/** Also available from the environment selector when the preview is current. */
export function EnvironmentPreviewDialog(props: PreviewProps & { onClose: () => void }) {
  const ref = useDialogFocus<HTMLDivElement>(props.onClose);
  const title = useId();
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={props.onClose} />
      <div role="dialog" ref={ref} aria-modal="true" aria-labelledby={title}
        className="relative max-h-[85vh] w-full max-w-md overflow-y-auto rounded-2xl border border-[var(--color-border)] bg-[var(--color-bg-elevated)] p-4 shadow-2xl">
        <h2 id={title} className="mb-2 break-words text-sm font-semibold">
          Preview · {props.name}{props.preview.label && ` · ${props.preview.label}`}
        </h2>
        <PreviewActions {...props} />
      </div>
    </div>
  );
}
