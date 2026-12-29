"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Database as VolumeIcon,
  FolderTree,
  FileText,
  Plus,
  Pencil,
  Trash2,
  Loader2,
  X,
} from "lucide-react";
import type { Mount, MountServiceType, MountType, Service } from "@/agent/lib/dokploy";
import {
  listMountsAction,
  createMountAction,
  updateMountAction,
  removeMountAction,
  type MountsResult,
} from "@/agent/lib/client-actions";
import { useDirtyGuard } from "@/agent/components/DirtyGuard";
import { inputCls, Field } from "@/agent/components/service/primitives";
import { useWork, type StartWork } from "@/agent/components/use-work";
import type { ComposeVolume } from "@/agent/lib/compose-volumes";
import { cn } from "@/agent/lib/utils";
import { formatVolumeBytes, type VolumeUsage } from "@/agent/lib/volume-usage";
import { MAX_FILE_CONTENT_BYTES, splitMountPaths, validateMount } from "@/agent/lib/mounts";

const TYPE_META: Record<MountType, { label: string; icon: React.ReactNode }> = {
  volume: { label: "Volume", icon: <VolumeIcon className="size-3.5" /> },
  bind: { label: "Bind", icon: <FolderTree className="size-3.5" /> },
  file: { label: "File", icon: <FileText className="size-3.5" /> },
};

/** The primary source a mount maps from — shown in the list row. */
function mountSource(m: Mount): string {
  if (m.type === "volume") return m.volumeName ?? "—";
  if (m.type === "bind") return m.hostPath ?? "—";
  return m.filePath ?? "—";
}

export function VolumesTab({ service }: { service: Service }) {
  const serviceType: MountServiceType =
    service.kind === "database" ? service.engine : service.kind;
  const declared = service.kind === "compose" ? service.declaredVolumes : undefined;
  const [mounts, setMounts] = useState<Mount[] | null>(null);
  const [usage, setUsage] = useState<VolumeUsage[]>([]);
  const [usageAvailable, setUsageAvailable] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [pending, start] = useWork();

  const applyResult = useCallback((res: MountsResult) => {
    if (res.ok) {
      setMounts(res.mounts);
      setUsage(res.usage);
      setUsageAvailable(res.usageAvailable);
      setLoadError(null);
    } else {
      setLoadError(res.error);
    }
  }, []);

  const reload = useCallback(async () => {
    applyResult(await listMountsAction(serviceType, service.id));
  }, [applyResult, serviceType, service.id]);

  // Initial load. Kicking the fetch off with .then (rather than awaiting in the
  // effect body) keeps the state update in a microtask; the guard drops a
  // response that resolves after the tab switched to another service.
  useEffect(() => {
    let live = true;
    listMountsAction(serviceType, service.id).then((res) => {
      if (live) applyResult(res);
    });
    return () => {
      live = false;
    };
  }, [applyResult, serviceType, service.id]);

  return (
    <div className="space-y-4">
      <p className="text-xs text-[var(--color-fg-muted)]">
        {service.kind === "compose" || service.serverId ? "Applies on next deploy. Add persistent volumes or files for this service."
          : "What an app saves outside of its volumes is lost when it stops, restarts or gets a new version. A new volume takes along what is in its folder now, and a running app starts again with it at once. Everything else applies on next deploy."}
      </p>

      {loadError && <p role="alert" className="text-xs text-[var(--color-danger)]">{loadError}</p>}
      {!usageAvailable && <p className="text-xs text-[var(--color-fg-subtle)]">Volume disk usage: unknown. Docker usage is unavailable.</p>}
      {declared?.error && <p role="alert" className="text-xs text-[var(--color-danger)]">{declared.error}</p>}

      {declared && declared.volumes.length > 0 && (
        <div className="space-y-2">
          {declared.volumes.map((volume, i) => (
            <ComposeVolumeRow key={`${volume.serviceName}:${volume.target}:${i}`} volume={volume} />
          ))}
        </div>
      )}

      {mounts === null && !loadError ? (
        <div className="flex items-center justify-center gap-2 py-6 text-xs text-[var(--color-fg-subtle)]">
          <Loader2 className="size-4 animate-spin" /> loading…
        </div>
      ) : mounts && mounts.length > 0 ? (
        <div className="space-y-2">
          {mounts.map((m) => (
            <MountRow
              key={m.mountId}
              mount={m}
              mounts={mounts}
              sizeBytes={usage.find((v) => v.mountId === m.mountId)?.sizeBytes ?? null}
              serviceType={serviceType}
              serviceId={service.id}
              pending={pending}
              start={start}
              onChanged={reload}
            />
          ))}
        </div>
      ) : (
        mounts && !loadError && !declared?.error && !declared?.volumes.length && usage.length === 0 && (
          <p className="text-xs text-[var(--color-fg-subtle)]">No mounts attached.</p>
        )
      )}

      {usage.filter((v) => !v.mountId).map((volume) => (
        <div key={volume.dockerName} className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="min-w-0 truncate font-mono" title={volume.dockerName ?? volume.volumeName}>{volume.volumeName}</span>
            <span className="shrink-0 text-[var(--color-fg-muted)]">{formatVolumeBytes(volume.sizeBytes)} on disk</span>
          </div>
          <p className="mt-1 text-[11px] text-[var(--color-fg-subtle)]">Managed in the Compose file</p>
        </div>
      ))}

      {adding ? (
        <MountForm
          serviceType={serviceType}
          serviceId={service.id}
          mounts={mounts ?? []}
          pending={pending}
          start={start}
          onDone={async () => {
            setAdding(false);
            await reload();
          }}
          onCancel={() => setAdding(false)}
        />
      ) : (
        <button
          disabled={pending || mounts === null || Boolean(loadError)}
          onClick={() => setAdding(true)}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--color-border-strong)] px-3 py-2 text-xs font-medium text-[var(--color-fg-muted)] hover:bg-[var(--color-surface)] hover:text-[var(--color-fg)] disabled:opacity-40"
        >
          <Plus className="size-4" /> Add mount
        </button>
      )}
    </div>
  );
}

function ComposeVolumeRow({ volume }: { volume: ComposeVolume }) {
  const label = volume.type === "volume"
    ? volume.source ? "Persistent named volume" : "Anonymous volume"
    : volume.type === "bind" ? "Bind mount"
      : volume.type === "tmpfs" ? "Temporary (tmpfs)" : "Compose mount";
  const source = volume.source ?? (volume.type === "volume" ? "Anonymous volume" : "—");

  return (
    <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2.5">
      <div className="flex items-center gap-2">
        <span className="flex items-center gap-1 rounded-md bg-[var(--color-bg-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--color-fg-muted)]">
          {volume.type === "bind" ? <FolderTree className="size-3.5" /> : <VolumeIcon className="size-3.5" />}
          {label}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-xs" title={volume.target}>
          {volume.target}
        </span>
      </div>
      <div className="mt-1 truncate font-mono text-[11px] text-[var(--color-fg-subtle)]" title={source}>
        {source}
      </div>
      <p className="mt-1 text-[11px] text-[var(--color-fg-subtle)]">
        Declared in compose · {volume.serviceName}
      </p>
    </div>
  );
}

function MountRow({
  mount,
  mounts,
  sizeBytes,
  serviceType,
  serviceId,
  pending,
  start,
  onChanged,
}: {
  mount: Mount;
  mounts: Mount[];
  sizeBytes: number | null;
  serviceType: MountServiceType;
  serviceId: string;
  pending: boolean;
  start: StartWork;
  onChanged: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const meta = TYPE_META[mount.type];

  function remove() {
    const fileNotice = mount.type === "file" ? " The managed source file is deleted immediately." : "";
    if (!confirm(`Remove mount at "${mount.mountPath}"? Data in named volumes is NOT deleted.${fileNotice} Applies on next deploy.`)) return;
    setError(null);
    start(async () => {
      const res = await removeMountAction(serviceType, serviceId, mount.mountId);
      if (res.ok) await onChanged();
      else setError(res.error);
    });
  }

  if (editing) return (
    <MountForm
      serviceType={serviceType}
      serviceId={serviceId}
      mounts={mounts}
      existing={mount}
      pending={pending}
      start={start}
      onDone={async () => {
        setEditing(false);
        await onChanged();
      }}
      onCancel={() => setEditing(false)}
    />
  );

  return (
    <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2.5">
      <div className="flex items-center gap-2">
        <span className="flex items-center gap-1 rounded-md bg-[var(--color-bg-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--color-fg-muted)]">
          {meta.icon}
          {meta.label}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-xs" title={mount.mountPath}>
          {mount.mountPath || "—"}
        </span>
        {mount.type === "bind" ? (
          <span className="text-[10px] text-[var(--color-fg-subtle)]">Read-only</span>
        ) : (
          <>
            <button
              onClick={() => setEditing(true)}
              disabled={pending}
              aria-label={`Edit mount ${mount.mountPath}`}
              className="flex shrink-0 items-center justify-center rounded-md p-1 text-[var(--color-fg-subtle)] hover:text-[var(--color-fg)] disabled:opacity-40"
            >
              <Pencil className="size-3.5" />
            </button>
            <button
              onClick={remove}
              disabled={pending}
              aria-label={`Remove mount ${mount.mountPath}`}
              className="flex shrink-0 items-center justify-center rounded-md p-1 text-[var(--color-fg-subtle)] hover:text-[var(--color-danger)] disabled:opacity-40"
            >
              {pending ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
            </button>
          </>
        )}
      </div>
      <div className="mt-1 truncate font-mono text-[11px] text-[var(--color-fg-subtle)]" title={mountSource(mount)}>
        {mountSource(mount)}
      </div>
      {mount.type === "volume" && (
        <p className="mt-1 text-xs text-[var(--color-fg-muted)]">{formatVolumeBytes(sizeBytes)} on disk</p>
      )}
      {error && <p role="alert" className="mt-1 text-xs text-[var(--color-danger)]">{error}</p>}
    </div>
  );
}

function MountForm({
  serviceType,
  serviceId,
  mounts,
  existing,
  pending,
  start,
  onDone,
  onCancel,
}: {
  serviceType: MountServiceType;
  serviceId: string;
  mounts: Mount[];
  existing?: Mount;
  pending: boolean;
  start: StartWork;
  onDone: () => Promise<void>;
  onCancel: () => void;
}) {
  const [type, setType] = useState<"volume" | "file">(existing?.type === "file" ? "file" : "volume");
  const [mountPath, setMountPath] = useState(existing?.mountPath ?? "");
  const [volumeName, setVolumeName] = useState(existing?.volumeName ?? "");
  const [content, setContent] = useState(existing?.content ?? "");
  const [error, setError] = useState<string | null>(null);
  const several = type === "volume" && !existing && serviceType !== "compose";
  useDirtyGuard("Volumes & mounts", !pending && (
    mountPath !== (existing?.mountPath ?? "") || volumeName !== (existing?.volumeName ?? "") || content !== (existing?.content ?? "")));

  function submit() {
    setError(null);
    const patch = {
      type,
      mountPath: mountPath.trim(),
      volumeName: type === "volume" ? volumeName.trim() : undefined,
      content: type === "file" ? content : undefined,
    };
    const validationError = (several ? splitMountPaths(patch.mountPath) : [patch.mountPath]).map((path) => validateMount(
      { ...patch, mountPath: path, filePath: type === "file" ? existing?.filePath ?? "config" : undefined },
      mounts,
      existing?.mountId
    )).find(Boolean);
    if (validationError) {
      setError(validationError);
      return;
    }
    start(async () => {
      const res = existing ? await updateMountAction(serviceType, serviceId, existing.mountId, patch) : await createMountAction({ serviceType, serviceId, ...patch });
      if (res.ok) await onDone();
      else setError(res.error);
    });
  }

  return (
    <fieldset disabled={pending} className="space-y-3 rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-surface)] p-3">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-[var(--color-fg-muted)]">
          {existing ? "Edit mount" : "New mount"}
        </span>
        <button
          onClick={onCancel}
          aria-label="Cancel"
          className="flex shrink-0 items-center justify-center rounded-md p-1 text-[var(--color-fg-subtle)] hover:text-[var(--color-fg)]"
        >
          <X className="size-3.5" />
        </button>
      </div>

      <div role="radiogroup" aria-label="Mount type" className="grid grid-cols-2 gap-1.5">
        {(["volume", "file"] as const).map((t) => (
          <button
            key={t}
            onClick={() => setType(t)}
            disabled={Boolean(existing)}
            role="radio"
            aria-checked={type === t}
            className={cn(
              "flex items-center justify-center gap-1.5 rounded-lg border px-2 py-1.5 text-xs font-medium transition-colors disabled:opacity-60",
              type === t
                ? "border-[var(--color-brand)] text-[var(--color-fg)]"
                : "border-[var(--color-border)] text-[var(--color-fg-muted)] hover:text-[var(--color-fg)]"
            )}
          >
            {TYPE_META[t].icon}
            {TYPE_META[t].label}
          </button>
        ))}
      </div>

      {type === "volume" && (
        <Field label="Volume name">
          <input
            value={volumeName}
            onChange={(e) => setVolumeName(e.target.value)}
            placeholder="my-data"
            autoFocus
            className={inputCls}
          />
        </Field>
      )}
      {type === "file" && (
        <Field label="Content" hint={`up to ${MAX_FILE_CONTENT_BYTES / 1024} KiB (UTF-8)`}>
          <textarea
            value={content}
            onChange={(e) => setContent(e.target.value)}
            spellCheck={false}
            placeholder={"NODE_ENV=production\nPORT=3000\n"}
            className="min-h-28 w-full resize-none rounded-lg border border-[var(--color-border-control)] bg-[var(--color-code-bg)] p-3 font-mono text-xs leading-relaxed text-[var(--color-fg)] outline-none focus:border-[var(--color-brand)] focus-visible:ring-2 focus-visible:ring-[var(--color-brand)]/50"
          />
        </Field>
      )}
      {existing?.type === "file" && (
        <p className="text-xs text-[var(--color-fg-muted)]">
          File content updates may be visible to a running app immediately.
        </p>
      )}

      <Field label="Mount path" hint={several ? "folder in the app, several with a space between them" : "path in the container"}>
        <input
          value={mountPath}
          onChange={(e) => setMountPath(e.target.value)}
          placeholder="/data"
          className={inputCls}
        />
      </Field>

      {error && <p role="alert" className="text-xs text-[var(--color-danger)]">{error}</p>}

      <div className="flex justify-end">
        <button
          onClick={submit}
          disabled={pending}
          className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--color-brand-strong)] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[var(--color-brand-deep)] disabled:opacity-40"
        >
          {pending && <Loader2 className="size-4 animate-spin" />}
          {existing ? "Save mount" : "Add mount"}
        </button>
      </div>
    </fieldset>
  );
}
