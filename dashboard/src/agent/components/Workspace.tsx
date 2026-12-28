"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AnimatePresence, MotionConfig, motion } from "framer-motion";
import type { ServiceReferenceGraph } from "@/agent/lib/service-references";
import { Boxes, RefreshCw, Network, LayoutGrid, FolderGit2, Rocket, Search, ScrollText } from "lucide-react";
import { useSearchParams } from "next/navigation";
import type { Service, ProjectNode} from "@/agent/lib/dokploy";
import { ServiceCard } from "@/agent/components/ServiceCard";
import { BulkActionDialog } from "@/agent/components/BulkActionDialog";
import { QuickDeployMenu } from "@/agent/components/QuickDeployMenu";
import { ProjectsPanel } from "@/agent/components/ProjectsPanel";
import { ActivityPanel } from "@/agent/components/ActivityPanel";
import { FlowCanvas } from "@/agent/components/canvas/FlowCanvas";
import { ServiceDrawer } from "@/agent/components/service/ServiceDrawer";
import { DuplicateServiceDialog } from "@/agent/components/service/DuplicateServiceDialog";
import { PanelErrorBoundary } from "@/agent/components/PanelErrorBoundary";
import { GettingStarted } from "@/agent/components/GettingStarted";
import { getWorkspaceScope, type OnboardingItem } from "@/agent/lib/onboarding";
import { KeyboardShortcuts } from "@/agent/components/KeyboardShortcuts";
import { ProjectLogs } from "@/agent/components/ProjectLogs";
import { useServiceDeeplink } from "@/agent/components/use-service-deeplink";
import { DeployNotifications } from "@/agent/components/DeployNotifications";
import { useWorkspacePolling } from "@/agent/components/use-workspace-polling";
import type { DeploymentEvent } from "@/agent/lib/deploy-notifications";
import { DirtyGuardProvider, useGuardedNavigation } from "@/agent/components/DirtyGuard";
import { cn } from "@/agent/lib/utils";
import { SessionExpiredBanner } from "@/agent/lib/client-actions";
import { isSessionExpired } from "@/agent/lib/session-expiry";
import { refreshWorkspace } from "@/agent/lib/workspace-refresh";
import {
  SERVICE_FILTERS,
  filterServices,
  readServiceFilter,
  serviceFilterShortcut,
  serviceFilterUrl,
  type ServiceFilter,
} from "@/agent/lib/service-filter";
import { emptySelection, reconcileSelection, replaceSelection, toggleSelection } from "@/agent/lib/bulk-selection";
import { BULK_ACTION_LABELS, type BulkAction } from "@/agent/lib/bulk-actions";

type View = "canvas" | "grid" | "logs";

/** Asked once: turning the phone doesn't change what somebody is looking at. */
let phone: boolean | undefined;
const isPhone = () => (phone ??= window.matchMedia("(max-width: 639px)").matches);
const never = () => () => {};

type WorkspaceProps = {
  services: Service[];
  projects: ProjectNode[];
  graph: ServiceReferenceGraph;
  userId: string | null;
  /** May not make apps of their own. */
  guest?: boolean;
  notificationScope: string;
};

export function Workspace(props: WorkspaceProps) {
  return <DirtyGuardProvider><WorkspaceContent {...props} /></DirtyGuardProvider>;
}

function WorkspaceContent({
  services: initialServices,
  projects: initialProjects,
  graph: initialGraph,
  notificationScope,
  userId,
  guest = false,
}: WorkspaceProps) {
  const [chosen, setView] = useState<View | null>(null);
  // On a phone, the cards of the canvas are too small to read and half of them stand outside.
  const small = useSyncExternalStore(never, isPhone, () => false);
  const view = chosen ?? (small ? "grid" : "canvas");
  const [duplicateSource, setDuplicateSource] = useState<Service | null>(null);
  const [projectsOpen, setProjectsOpen] = useState(false);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [deployOpen, setDeployOpen] = useState(false);
  const [makingFirst, setMakingFirst] = useState(false);
  const [deployment, setDeployment] = useState<DeploymentEvent | null>(null);
  const [activityOpen, setActivityOpen] = useState(false);
  const { services, projects, graph } = useWorkspacePolling({
    services: initialServices,
    projects: initialProjects,
    graph: initialGraph,
  }, projectId);
  const currentProject = projects.some((p) => p.projectId === projectId) ? projectId : null;
  const drawer = useServiceDeeplink(services);
  const { navigate } = useGuardedNavigation();
  const openService = (id: string) => navigate(() => {
    setDeployment(null);
    drawer.open(id);
  }, drawer.service?.id === id && drawer.tab === "overview");
  const { onDeployed } = drawer;
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);

  // Remember the last viewed project, including services opened by deep link,
  // after the guarded drawer closes to show project deletion confirmation.
  const activeProjectId = drawer.service?.projectId ?? null;
  if (activeProjectId !== null && activeProjectId !== selectedProjectId) {
    setSelectedProjectId(activeProjectId);
  }

  const openProjects = () => navigate(() => {
    drawer.close();
    setProjectsOpen(true);
  });

  const scope = useMemo(() => getWorkspaceScope(projects, services, graph.edges, currentProject), [projects, services, graph.edges, currentProject]);
  const visibleServices = scope.services;
  const visibleGraph = useMemo<ServiceReferenceGraph>(() => {
    if (!scope.project) return graph;
    const visibleIds = new Set(visibleServices.map((s) => s.id));
    return { edges: graph.edges.filter((e) => visibleIds.has(e.source) && visibleIds.has(e.target)), warnings: graph.warnings };
  }, [graph, scope.project, visibleServices]);

  const searchParams = useSearchParams();
  const params = searchParams.toString();
  const [previousParams, setPreviousParams] = useState(params);
  const [filter, setFilter] = useState(() => readServiceFilter(searchParams));
  // Keep typing synchronous (including the caret), while accepting URL changes
  // from reloads and browser navigation. History updates use a React transition.
  if (params !== previousParams) {
    setPreviousParams(params);
    setFilter(readServiceFilter(searchParams));
  }
  const searchRef = useRef<HTMLInputElement>(null);
  const { matches, counts } = filterServices(visibleServices, filter);
  const matchingIds = new Set(matches.map((service) => service.id));
  const updateFilter = useCallback((next: ServiceFilter) => {
    setFilter(next);
    window.history.replaceState(null, "", serviceFilterUrl(window.location.href, next));
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      const action = serviceFilterShortcut(event, {
        editable: !!target?.closest("input, textarea, select, [role='textbox']") || !!target?.isContentEditable,
        overlayOpen: !!document.querySelector("[role='dialog'], [aria-modal='true'], [role='menu'], [role='combobox'][aria-expanded='true']"),
        searchFocused: target === searchRef.current,
      });
      if (!action) return;
      event.preventDefault();
      if (action === "focus") searchRef.current?.focus();
      else updateFilter({ ...readServiceFilter(new URLSearchParams(window.location.search)), q: "" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [updateFilter]);


  // Deploy progress for the checklist comes from useWorkspacePolling above.

  const navigateChecklist = (item: OnboardingItem) => {
    if (item.id === "project" || item.id === "environment") {
      setProjectsOpen(true);
    } else if (item.serviceId) {
      const serviceId = item.serviceId;
      navigate(() => {
        setDeployment(null);
        drawer.open(serviceId, item.id === "domain" ? "domains" : item.id === "variable" ? "variables" : "overview");
      });
    } else {
      setDeployOpen(true);
    }
  };
  const [bulkSelection, setBulkSelection] = useState(emptySelection);
  const [bulkRequest, setBulkRequest] = useState<{ action: BulkAction; services: Service[] } | null>(null);
  const serviceIds = useMemo(() => visibleServices.map((service) => service.id), [visibleServices]);
  const selection = useMemo(() => reconcileSelection(bulkSelection, serviceIds), [bulkSelection, serviceIds]);
  if (selection.ids.length !== bulkSelection.ids.length || selection.anchor !== bulkSelection.anchor) {
    setBulkSelection(selection);
  }
  const selectedServices = visibleServices.filter((service) => selection.ids.includes(service.id));
  const onCanvasSelection = useCallback((ids: string[]) => {
    setBulkSelection((current) => replaceSelection(current, serviceIds, ids));
  }, [serviceIds]);

  return (
    <MotionConfig reducedMotion="user">
    <SessionExpiredBanner />
    <div className="mx-auto max-w-7xl pt-[max(2rem,env(safe-area-inset-top))] pb-[max(6rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] sm:pl-[max(1.5rem,env(safe-area-inset-left))] sm:pr-[max(1.5rem,env(safe-area-inset-right))]">
      <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="display text-4xl">Apps</h1>
          <p className="mt-1.5 text-sm text-[var(--color-fg-muted)]">
            The apps and databases in your projects.
          </p>
        </div>
        <div className="relative flex w-full min-w-0 max-w-full flex-wrap items-center gap-2 sm:w-auto max-lg:[&_button]:min-h-10 max-lg:[&_button]:min-w-10">
          <select
            aria-label="Current project"
            value={currentProject ?? ""}
            onChange={(e) => {
              const nextProject = e.target.value || null;
              navigate(() => {
                setProjectId(nextProject);
                setDeployment(null);
                drawer.close();
              });
            }}
            className="max-w-40 rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] px-2 py-2 text-xs"
          >
            <option value="">All projects</option>
            {projects.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}
          </select>
          <DeployNotifications
            key={notificationScope}
            services={services}
            projectId={currentProject}
            storageKey={`switchyard:deploy-activity:v1:${notificationScope}`}
            onViewLogs={(event) => navigate(() => {
              setDeployment(event);
              drawer.open(event.serviceId, "logs");
            })}
          />
          <div className="flex rounded-lg border border-[var(--color-border-strong)] p-0.5 max-sm:w-full">
            <ViewToggle active={view === "canvas"} onClick={() => setView("canvas")}>
              <Network className="size-3.5" /> Canvas
            </ViewToggle>
            <ViewToggle active={view === "grid"} onClick={() => setView("grid")}>
              <LayoutGrid className="size-3.5" /> Grid
            </ViewToggle>
            <ViewToggle active={view === "logs"} onClick={() => setView("logs")}>
              <ScrollText className="size-3.5" /> Logs
            </ViewToggle>
          </div>
          <button
            onClick={openProjects}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--color-border-strong)] px-3 py-2 text-xs font-medium text-[var(--color-fg-muted)] hover:bg-[var(--color-surface)] hover:text-[var(--color-fg)] max-lg:min-h-10"
          >
            <FolderGit2 className="size-3.5" /> Projects
          </button>
          <button
            onClick={() => setActivityOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--color-border-strong)] px-3 py-2 text-xs font-medium text-[var(--color-fg-muted)] hover:bg-[var(--color-surface)] hover:text-[var(--color-fg)] max-lg:min-h-10"
          >
            <Rocket className="size-3.5" /> Deployments
          </button>
          <button
            onClick={() => void refreshWorkspace().then((fetched) => {
              // The reloaded page says why, for example that Dokploy doesn't answer.
              if (!fetched && !isSessionExpired()) window.location.reload();
            })}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--color-border-strong)] px-3 py-2 text-xs font-medium text-[var(--color-fg-muted)] hover:bg-[var(--color-surface)] hover:text-[var(--color-fg)] max-lg:min-h-10"
          >
            <RefreshCw className="size-3.5" /> <span className="sr-only sm:not-sr-only">Refresh</span>
          </button>
          <KeyboardShortcuts />
          {!guest && <QuickDeployMenu key={scope.project?.projectId ?? "all"} projects={scope.projects} onDeployed={onDeployed} menuOpen={deployOpen} onMenuOpenChange={setDeployOpen} />}
        </div>
        <div className="flex w-full flex-wrap items-center gap-3">
          <div className="relative w-full sm:w-72">
            <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-2.5 size-4 text-[var(--color-fg-subtle)]" />
            <input
              ref={searchRef}
              type="search"
              aria-label="Search services"
              aria-describedby="service-search-hint"
              aria-keyshortcuts="/ Escape"
              placeholder="Search services…"
              value={filter.q}
              onChange={(event) => updateFilter({ ...filter, q: event.target.value })}
              className="w-full rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-surface)] py-2 pl-9 pr-3 text-sm outline-none placeholder:text-[var(--color-fg-subtle)] focus:border-[var(--color-brand)] focus:ring-1 focus:ring-[var(--color-brand)]"
            />
          </div>
          <span id="service-search-hint" className="text-xs text-[var(--color-fg-subtle)] max-sm:hidden">
            / to search · Esc to clear
          </span>
          <div role="group" aria-label="Filter services by status" className="flex flex-wrap gap-1.5">
            {SERVICE_FILTERS.map(({ value, label }) => (
              <button
                key={value}
                type="button"
                aria-pressed={filter.status === value}
                onClick={() => updateFilter({ ...filter, status: value })}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1.5 text-xs font-medium transition-colors",
                  filter.status === value
                    ? "border-[var(--color-brand)] bg-[var(--color-brand-soft)] text-[var(--color-brand)]"
                    : "border-[var(--color-border-strong)] text-[var(--color-fg-muted)] hover:bg-[var(--color-surface)] hover:text-[var(--color-fg)]"
                )}
              >
                {label} <span className="tabular-nums">{counts[value]}</span>
              </button>
            ))}
          </div>
          <span role="status" className="text-xs text-[var(--color-fg-muted)]">
            {matches.length} of {visibleServices.length} services
          </span>
        </div>
      </header>

      {selection.ids.length > 0 && (
        <div role="region" aria-label="Bulk service actions" className="sticky top-2 z-20 mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] p-3 shadow-lg">
          <span className="mr-auto text-sm font-medium">{selection.ids.length} selected</span>
          {(Object.keys(BULK_ACTION_LABELS) as BulkAction[]).map((action) => (
            <button
              key={action}
              type="button"
              disabled={bulkRequest !== null}
              onClick={() => setBulkRequest({ action, services: selectedServices })}
              className="rounded-lg border border-[var(--color-border-strong)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--color-surface-hover)] disabled:opacity-40"
            >
              {BULK_ACTION_LABELS[action]}
            </button>
          ))}
          <button type="button" disabled={bulkRequest !== null} onClick={() => setBulkSelection(emptySelection)} className="px-2 py-1.5 text-xs text-[var(--color-fg-muted)] hover:text-[var(--color-fg)] disabled:opacity-40">
            Clear selection
          </button>
        </div>
      )}

      <div className="relative">
        {view !== "logs" && visibleServices.length > 0 && matches.length === 0 && (
          <div className={cn(
            "flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-[var(--color-border-strong)] bg-[var(--color-surface)] p-5",
            view === "canvas" ? "absolute inset-x-4 top-4 z-10" : "mb-4"
          )}>
            <div>
              <h2 className="text-sm font-medium">No services match your filters</h2>
              <p className="mt-1 text-xs text-[var(--color-fg-muted)]">Try another search or status.</p>
            </div>
            <button
              type="button"
              onClick={() => updateFilter({ q: "", status: "all" })}
              className="rounded-lg bg-[var(--color-brand-soft)] px-3 py-2 text-xs font-medium text-[var(--color-brand)] hover:bg-[var(--color-surface-hover)]"
            >
              Clear filters
            </button>
          </div>
        )}

        {view === "logs" ? (
          <ProjectLogs key={currentProject ?? "all"} projects={projects} selectedProjectId={currentProject} />
        ) : guest && scope.services.length === 0 ? (
          <NothingShown />
        ) : scope.services.length === 0 || makingFirst ? (
          <EmptyState key={scope.project?.projectId ?? "all"} projects={scope.projects} projectName={scope.project?.name} onDeployed={onDeployed} onMaking={setMakingFirst} />
        ) : view === "canvas" ? (
          <PanelErrorBoundary>
            <FlowCanvas key={scope.project?.projectId ?? "all"} services={visibleServices} allServices={services} graph={visibleGraph} matchingIds={matchingIds} projects={projects} onDeployed={onDeployed} onSelect={(s) => openService(s.id)} selectedIds={selection.ids} onSelectionChange={onCanvasSelection} selectionDisabled={bulkRequest !== null} onDuplicate={setDuplicateSource} />
          </PanelErrorBoundary>
        ) : (
          <>
          {matches.length > 0 && <p className="mb-3 text-xs text-[var(--color-fg-subtle)]">Select services with the checkboxes.<span className="max-sm:hidden"> Shift-click to select a range.</span></p>}
          <motion.div layout className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <AnimatePresence mode="popLayout">
              {matches.map((s) => (
                <ServiceCard
                  key={`${s.kind}:${s.id}`}
                  service={s}
                  onOpen={() => openService(s.id)}
                  selected={selection.ids.includes(s.id)}
                  selectionDisabled={bulkRequest !== null}
                  onToggleSelection={(shift) => setBulkSelection((current) => toggleSelection(current, matches.map((match) => match.id), s.id, shift))}
                />
              ))}
            </AnimatePresence>
          </motion.div>
          </>
        )}
      </div>

      {!guest && <GettingStarted key={userId} projects={projects} services={services} userId={userId} onNavigate={navigateChecklist} />}
      {bulkRequest && <BulkActionDialog {...bulkRequest} onClose={() => setBulkRequest(null)} />}
      <ServiceDrawer deploymentId={deployment?.serviceId === drawer.service?.id ? deployment?.deploymentId : undefined} services={services} onSelectService={openService} service={drawer.service} tab={drawer.tab} sessionKey={drawer.scope} onTabChange={drawer.selectTab} onClose={drawer.close} onDuplicate={setDuplicateSource} />
      {duplicateSource && (
        <DuplicateServiceDialog
          key={`${duplicateSource.kind}:${duplicateSource.id}`}
          service={duplicateSource}
          projects={projects}
          services={services}
          onClose={() => setDuplicateSource(null)}
          onOpen={(id) => {
            setDuplicateSource(null);
            onDeployed(id);
          }}
        />
      )}
      {drawer.notFound && (
        <div role="status" className="fixed bottom-5 left-1/2 z-[60] -translate-x-1/2 rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] px-4 py-2 text-sm shadow-lg">
          Service not found
        </div>
      )}
      <DirtyGuardProvider scope="projects">
        <ProjectsPanel open={projectsOpen} onClose={() => setProjectsOpen(false)} projects={projects} services={services} selectedProjectId={activeProjectId ?? currentProject ?? selectedProjectId} />
      </DirtyGuardProvider>
      {activityOpen && (
        <ActivityPanel
          projects={projects}
          onClose={() => setActivityOpen(false)}
          onSelect={(entry) => navigate(() => {
            setActivityOpen(false);
            setDeployment(null);
            drawer.open(entry.serviceId, "deployments");
            void refreshWorkspace();
          })}
        />
      )}
    </div>
    </MotionConfig>
  );
}

function ViewToggle({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "inline-flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors max-lg:min-h-10 max-sm:flex-1",
        active
          ? "bg-[var(--color-surface-hover)] text-[var(--color-fg)]"
          : "text-[var(--color-fg-muted)] hover:text-[var(--color-fg)]"
      )}
    >
      {children}
    </button>
  );
}

/** For somebody the owner let in, who may not make apps of their own. */
function NothingShown() {
  return (
    <div className="rounded-2xl border border-dashed border-[var(--color-border-strong)] px-5 py-14 text-center sm:px-10">
      <h2 className="text-lg font-semibold">Nobody has shown you an app yet</h2>
      <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-[var(--color-fg-muted)]">
        Here you see the apps that the owner of this Switchyard shows you. Ask them to show you a project. It appears here by itself.
      </p>
    </div>
  );
}

/** Stays until its window is closed: the page knows of the first service before that is up, and before it is clear whether it works. */
function EmptyState({
  projects,
  projectName,
  onDeployed,
  onMaking,
}: {
  projects: ProjectNode[];
  projectName?: string;
  onDeployed: (id: string) => void;
  onMaking: (making: boolean) => void;
}) {
  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      className="min-w-0 rounded-2xl border border-dashed border-[var(--color-border-strong)] px-5 py-10 text-center sm:px-10 sm:py-14"
    >
      <div className="mx-auto flex size-14 items-center justify-center rounded-2xl bg-[var(--color-brand-soft)] text-[var(--color-brand)]">
        <Boxes className="size-7" />
      </div>
      <h2 className="mt-4 text-lg font-semibold">{projectName ? `${projectName} is ready for its first service` : "Bring your first project to life"}</h2>
      <p className="mx-auto mb-7 mt-2 w-full max-w-md text-sm text-[var(--color-fg-muted)]">
        Start with your code, a container image, or a database. We&apos;ll help you get it running.
      </p>
      <QuickDeployMenu variant="cards" projects={projects} onDeployed={onDeployed} onShowing={onMaking} />
    </motion.div>
  );
}
