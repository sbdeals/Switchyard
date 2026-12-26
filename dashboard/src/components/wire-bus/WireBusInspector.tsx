import { useId, useState } from "react";
import dynamic from "next/dynamic";
import { Cable, X } from "lucide-react";
import { PanelErrorBoundary } from "@/components/PanelErrorBoundary";
import { useDialogFocus } from "@/components/use-focus-trap";
import type { ProjectNode } from "@/lib/dokploy";
import { isWireId, looksSensitive } from "@/lib/wire-bus/validation";

type WireProject = Pick<ProjectNode, "projectId" | "name">;

export function inspectorScope(projects: WireProject[], selectedProjectId: string | null) {
  return {
    projects: projects.filter(p => isWireId(p.projectId))
      .map(({ projectId, name }) => ({ projectId, name: looksSensitive(name) ? projectId : name })),
    // A removed or invalid selection must prompt for a project, never
    // silently select a different tenant.
    selectedProjectId: selectedProjectId === null || isWireId(selectedProjectId) ? selectedProjectId : "",
  };
}

// Keep the dialog controls mounted even while its inspector bundle is
// loading, or if the request fails while the workspace is still open.
const ProjectWires = dynamic(() => import("./ProjectWires").then((m) => m.ProjectWires), {
  loading: () => <p role="status">Loading wires…</p>,
});

export function WireBusInspector({ projects, selectedProjectId, initialPreview, onClose }: {
  projects: WireProject[];
  selectedProjectId: string | null;
  initialPreview?: boolean;
  onClose: () => void;
}) {
  const titleId = useId();
  const dialogRef = useDialogFocus<HTMLElement>(onClose);
  const [selection, setSelection] = useState(selectedProjectId ?? projects[0]?.projectId);
  const project = projects.find((p) => p.projectId === selection);

  return (
    <div className="fixed inset-0 z-[70]">
      <div className="sy-overlay absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={onClose} />
      <aside
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="sy-panel absolute inset-y-0 right-0 flex w-full max-w-3xl flex-col border-l border-border-strong bg-bg-elevated text-xs shadow-2xl"
      >
        <header className="flex flex-wrap items-center gap-3 border-b border-border-strong px-4 py-4 sm:px-6">
          <h2 id={titleId} className="mr-auto flex items-center gap-2 text-base font-semibold">
            <Cable className="size-5 text-brand" /> Wire Bus &amp; Privacy Router
          </h2>
          {projects.length > 0 && (
            <select
              aria-label="Wire project"
              value={project?.projectId ?? ""}
              onChange={(event) => setSelection(event.target.value)}
              className="max-w-56 rounded-lg border border-border-control bg-surface px-3 py-2 max-sm:order-last max-sm:w-full max-sm:max-w-none"
            >
              {!project && <option value="">Choose a project</option>}
              {projects.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}
            </select>
          )}
          <button type="button" data-autofocus aria-label="Close wire inspector" onClick={onClose} className="rounded-lg p-2 text-fg-muted hover:bg-surface-hover hover:text-fg">
            <X className="size-4" />
          </button>
        </header>
        <PanelErrorBoundary key={project?.projectId} role="region" aria-label="Wire inspector details" tabIndex={0}
          className="flex-1 overflow-y-auto overscroll-contain p-4 sm:p-6">
          {project ? <ProjectWires projectId={project.projectId} initialPreview={initialPreview} /> : (
            <p role="status" className="py-10 text-center text-fg-muted">
              {projects.length ? "Choose a project to inspect its wires." : "Create a project to start inspecting wires."}
            </p>
          )}
        </PanelErrorBoundary>
      </aside>
    </div>
  );
}
