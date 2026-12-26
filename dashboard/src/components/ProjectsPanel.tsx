"use client";

import { useEffect, useState, useTransition } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { X, Plus, Settings, Trash2, Star, Layers, Loader2, GitCompareArrows, Settings2, ArrowLeft } from "lucide-react";
import type { ProjectNode, Service } from "@/lib/dokploy";
import { favoritesFirst } from "@/lib/project-favorites";
import { deleteImpact } from "@/lib/delete-impact";
import { DeleteConfirmDialog } from "@/components/DeleteConfirmDialog";
import {
  createProjectAction,
  createEnvironmentAction,
  removeEnvironmentAction,
  type ActionResult,
} from "@/lib/client-actions";
import { useDialogFocus } from "@/components/use-focus-trap";
import { ProjectSettings } from "@/components/ProjectSettings";
import { formatVolumeBytes } from "@/lib/volume-usage";
import { refreshWorkspace } from "@/lib/workspace-refresh";
import { SharedVariablesPanel } from "@/components/SharedVariablesPanel";
import { EnvironmentCompare } from "@/components/EnvironmentCompare";
import { DuplicateEnvironmentForm } from "@/components/DuplicateEnvironmentForm";
import { EnvironmentPreviewBadge } from "@/components/EnvironmentPreviewBadge";

export function ProjectsPanel({
  open,
  onClose,
  projects,
  selectedProjectId,
  services,
  favorites = new Set(),
  onToggleFavorite,
}: {
  open: boolean;
  onClose: () => void;
  projects: ProjectNode[];
  selectedProjectId: string | null;
  services: Service[];
  favorites?: ReadonlySet<string>;
  onToggleFavorite?: (projectId: string) => void;
}) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [newProject, setNewProject] = useState("");
  const [settingsProjectId, setSettingsProjectId] = useState<string | null>(null);
  const [newEnv, setNewEnv] = useState<Record<string, string>>({});
  const [settingsId, setSettingsId] = useState<string | null>(null);
  const settingsProject = projects.find((p) => p.projectId === settingsId);
  const [deleting, setDeleting] = useState<{
    name: string;
    resource: string;
    impact: string[];
    confirm: () => Promise<ActionResult>;
  } | null>(null);
  const [compareProjectId, setCompareProjectId] = useState<string | null>(null);
  const comparingProject = projects.find((project) => project.projectId === compareProjectId && project.environments.length >= 2);
  const [duplicate, setDuplicate] = useState<{ project: ProjectNode; environmentId: string; name: string } | null>(null);
  const [duplicating, setDuplicating] = useState(false);
  useEffect(() => {
    if (open) void refreshWorkspace({ volumes: true });
  }, [open]);
  const close = () => {
    if (duplicating) return;
    setSettingsProjectId(null);
    setDuplicate(null);
    setCompareProjectId(null);
    setSettingsId(null);
    onClose();
  };

  const act = (fn: () => Promise<ActionResult>) => {
    setError(null);
    start(async () => {
      const r = await fn();
      if (!r.ok) setError(r.error);
      else void refreshWorkspace({ volumes: true });
    });
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 max-sm:pb-[max(1rem,env(safe-area-inset-bottom))] max-sm:pl-[max(1rem,env(safe-area-inset-left))] max-sm:pr-[max(1rem,env(safe-area-inset-right))] max-sm:pt-[max(1rem,env(safe-area-inset-top))]"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
        >
          <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={close} />
          <FocusTrapPanel
            onClose={close}
            role="dialog"
            aria-modal="true"
            aria-labelledby="projects-panel-title"
            initial={{ opacity: 0, scale: 0.96, y: 16 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 8 }}
            transition={{ type: "spring", stiffness: 300, damping: 28 }}
            className={`relative flex max-h-[80vh] w-full ${comparingProject ? "max-w-6xl" : settingsProject ? "max-w-2xl" : "max-w-lg"} flex-col overflow-hidden rounded-2xl border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] shadow-2xl max-sm:max-h-[calc(100dvh-max(1rem,env(safe-area-inset-top))-max(1rem,env(safe-area-inset-bottom)))] max-lg:[&_button]:min-h-10 max-lg:[&_button]:min-w-10 max-lg:[&_input]:min-h-10 max-lg:[&_select]:min-h-10`}
          >
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--color-border)] px-4 py-4 sm:px-5">
              <div className="flex min-w-0 items-center gap-2">
                {settingsProject && <IconBtn title="Back to projects" onClick={() => setSettingsId(null)}><ArrowLeft className="size-4" /></IconBtn>}
                <h2 id="projects-panel-title" className="truncate text-sm font-semibold">{settingsProjectId ? "Project settings" : comparingProject ? "Compare environments" : duplicate ? "Duplicate environment" : settingsProject ? `${settingsProject.name} · Shared variables` : "Projects & environments"}</h2>
              </div>
              <button
                onClick={close}
                disabled={duplicating}
                aria-label="Close projects"
                className="flex shrink-0 items-center justify-center rounded-md p-1 text-[var(--color-fg-subtle)] hover:bg-[var(--color-surface)] hover:text-[var(--color-fg)]"
              >
                <X className="size-4" />
              </button>
            </div>

            {settingsProjectId ? (
              <ProjectSettings
                key={settingsProjectId}
                projectId={settingsProjectId}
                selectedProjectId={selectedProjectId}
                onBack={() => setSettingsProjectId(null)}
                onDeleted={() => setSettingsProjectId(null)}
              />
            ) : comparingProject ? (
              <EnvironmentCompare
                key={comparingProject.projectId}
                project={comparingProject}
                onBack={() => {
                  const projectId = comparingProject.projectId;
                  setCompareProjectId(null);
                  requestAnimationFrame(() => document.getElementById(`compare-project-${projectId}`)?.focus());
                }}
              />
            ) : (
            <>
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-5">
              {settingsProject ? <SharedVariablesPanel key={settingsProject.projectId} project={settingsProject} /> : duplicate ? (
                <DuplicateEnvironmentForm
                  project={duplicate.project}
                  environmentId={duplicate.environmentId}
                  environmentName={duplicate.name}
                  services={services.filter((s) => s.projectId === duplicate.project.projectId && s.environmentId === duplicate.environmentId)}
                  onBack={() => setDuplicate(null)}
                  onBusyChange={setDuplicating}
                />
              ) : favoritesFirst(projects, favorites).map((p) => (
                <div
                  key={p.projectId}
                  className="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-3"
                >
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      aria-label={`Favorite ${p.name}`}
                      aria-pressed={favorites.has(p.projectId)}
                      title={favorites.has(p.projectId) ? "Remove from favorites" : "Add to favorites"}
                      onClick={() => onToggleFavorite?.(p.projectId)}
                      className="-ml-1 shrink-0 rounded-md p-1 text-[var(--color-fg-subtle)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-brand)] aria-pressed:text-[var(--color-warn)]"
                    >
                      <Star aria-hidden="true" className="size-4" fill={favorites.has(p.projectId) ? "currentColor" : "none"} />
                    </button>
                    <span className="min-w-0 flex-1 truncate text-sm font-medium">{p.name}</span>
                    <IconBtn title={`Shared variables for ${p.name}`} onClick={() => setSettingsId(p.projectId)}>
                      <Settings2 className="size-3.5" />
                    </IconBtn>
                    <button
                      type="button"
                      onClick={() => setSettingsProjectId(p.projectId)}
                      aria-label={`Project settings for ${p.name}`}
                      className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-[var(--color-fg-muted)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-fg)]"
                    >
                      <Settings className="size-3.5" /> Project settings
                    </button>
                  </div>

                  <p className="mt-2 pl-6 text-xs text-[var(--color-fg-muted)]">
                    Volume disk usage: {formatVolumeBytes(p.volumeSizeBytes)}
                  </p>
                  {p.environments.length >= 2 && (
                    <button
                      id={`compare-project-${p.projectId}`}
                      onClick={() => setCompareProjectId(p.projectId)}
                      className="mt-2 ml-6 inline-flex items-center gap-1.5 rounded-md text-xs text-[var(--color-fg-muted)] hover:text-[var(--color-fg)]"
                    >
                      <GitCompareArrows className="size-3.5" /> Compare environments
                    </button>
                  )}

                  <div className="mt-2 space-y-1 sm:pl-6">
                    {p.environments.map((e) => (
                      <div key={e.environmentId} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                        <Layers className="size-3.5 shrink-0 text-[var(--color-fg-subtle)]" />
                        <span className="min-w-0 flex-1 truncate text-[var(--color-fg-muted)]">{e.name}</span>
                        <button
                          onClick={() => setDuplicate({ project: p, environmentId: e.environmentId, name: e.name })}
                          aria-label={`Duplicate ${e.name} environment`}
                          className="rounded-md px-1.5 py-1 text-[var(--color-fg-muted)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-fg)]"
                        >
                          Duplicate
                        </button>
                        {!e.isDefault && (
                          <IconBtn
                            title="Delete environment"
                            danger
                            onClick={() => {
                              const contents = services.filter((s) => s.projectId === p.projectId && s.environmentId === e.environmentId);
                              setDeleting({
                                name: e.name,
                                resource: "environment",
                                impact: deleteImpact(contents),
                                confirm: () => removeEnvironmentAction(e.environmentId, contents.map((s) => s.id)),
                              });
                            }}
                          >
                            <Trash2 className="size-3" />
                          </IconBtn>
                        )}
                        {e.preview && !e.isDefault && (
                          <EnvironmentPreviewBadge
                            projectId={p.projectId}
                            environmentId={e.environmentId}
                            name={e.name}
                            preview={e.preview}
                            services={services.filter((s) => s.projectId === p.projectId && s.environmentId === e.environmentId)}
                          />
                        )}
                      </div>
                    ))}
                    <div className="flex items-center gap-1.5 pt-1">
                      <input
                        value={newEnv[p.projectId] ?? ""}
                        onChange={(ev) => setNewEnv((m) => ({ ...m, [p.projectId]: ev.target.value }))}
                        onKeyDown={(ev) => {
                          if (ev.key === "Enter" && (newEnv[p.projectId] ?? "").trim()) {
                            act(() => createEnvironmentAction(p.projectId, newEnv[p.projectId].trim()));
                            setNewEnv((m) => ({ ...m, [p.projectId]: "" }));
                          }
                        }}
                        placeholder="new environment"
                        aria-label="New environment name"
                        className="min-w-0 flex-1 rounded-md border border-[var(--color-border-control)] bg-[var(--color-bg-elevated)] px-2 py-1 text-xs outline-none placeholder:text-[var(--color-fg-subtle)] focus:border-[var(--color-brand)] focus-visible:ring-2 focus-visible:ring-[var(--color-brand)]/50"
                      />
                      <button
                        onClick={() => {
                          if ((newEnv[p.projectId] ?? "").trim()) {
                            act(() => createEnvironmentAction(p.projectId, newEnv[p.projectId].trim()));
                            setNewEnv((m) => ({ ...m, [p.projectId]: "" }));
                          }
                        }}
                        className="shrink-0 rounded-md border border-[var(--color-border-strong)] px-2 py-1 text-xs text-[var(--color-fg-muted)] hover:bg-[var(--color-surface-hover)]"
                      >
                        Add env
                      </button>
                    </div>
                  </div>
                </div>
              ))}
              {!settingsProject && !duplicate && projects.length === 0 && (
                <p className="text-center text-xs text-[var(--color-fg-subtle)]">No projects yet.</p>
              )}
            </div>

            {!settingsProject && !comparingProject && !duplicate && <div className="shrink-0 border-t border-[var(--color-border)] px-4 py-4 sm:px-5">
              {error && <p role="alert" className="mb-2 text-xs text-[var(--color-danger)]">{error}</p>}
              <div className="flex items-center gap-2">
                <input
                  value={newProject}
                  onChange={(e) => setNewProject(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && newProject.trim()) {
                      act(() => createProjectAction(newProject.trim()));
                      setNewProject("");
                    }
                  }}
                  placeholder="new project name"
                  aria-label="New project name"
                  className="min-w-0 flex-1 rounded-lg border border-[var(--color-border-control)] bg-[var(--color-surface)] px-3 py-2 text-sm outline-none placeholder:text-[var(--color-fg-subtle)] focus:border-[var(--color-brand)] focus-visible:ring-2 focus-visible:ring-[var(--color-brand)]/50"
                />
                <button
                  onClick={() => {
                    if (newProject.trim()) {
                      act(() => createProjectAction(newProject.trim()));
                      setNewProject("");
                    }
                  }}
                  disabled={pending || !newProject.trim()}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[var(--color-brand-strong)] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[var(--color-brand-deep)] disabled:opacity-40"
                >
                  {pending ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
                  Project
                </button>
              </div>
            </div>}
            </>
            )}
          </FocusTrapPanel>
          {deleting && (
            <DeleteConfirmDialog
              name={deleting.name}
              resource={deleting.resource}
              impact={deleting.impact}
              onConfirm={deleting.confirm}
              onClose={() => setDeleting(null)}
              onDeleted={() => void refreshWorkspace({ volumes: true })}
            />
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/**
 * motion.div that mounts and unmounts with the overlay it renders, so
 * useDialogFocus (whose effect runs on mount) can trap focus for exactly the
 * overlay's lifetime.
 */
function FocusTrapPanel({
  onClose,
  ...props
}: { onClose: () => void } & React.ComponentProps<typeof motion.div>) {
  const ref = useDialogFocus<HTMLDivElement>(onClose);
  return <motion.div {...props} ref={ref} />;
}

function IconBtn({
  children,
  onClick,
  title,
  danger,
}: {
  children: React.ReactNode;
  onClick: () => void;
  title: string;
  danger?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      title={title}
      aria-label={title}
      className={
        "flex shrink-0 items-center justify-center rounded-md p-1 text-[var(--color-fg-subtle)] hover:bg-[var(--color-surface-hover)] " +
        (danger ? "hover:text-[var(--color-danger)]" : "hover:text-[var(--color-fg)]")
      }
    >
      {children}
    </button>
  );
}
