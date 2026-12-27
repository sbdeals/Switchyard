"use client";

import { useCallback, useEffect, useId, useRef, useState, useTransition, type CSSProperties } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { reveal, panelDurationMs } from "@/lib/motion";
import { TabIndicator } from "./TabIndicator";
import { useDialogFocus } from "@/components/use-focus-trap";
import { DirtyGuardScope, useDirtyGuard } from "@/components/DirtyGuard";
import {
  X,
  Rocket,
  Cpu,
  ScrollText,
  Settings2,
  SlidersHorizontal,
  KeyRound,
  Plug,
  Globe,
  FileCode,
  Archive,
  Hammer,
  Clock,
  HardDrive,
  Server,
  TerminalSquare,
  Table2,
  Copy,
} from "lucide-react";
import type { Database, DatabasePatch, Service } from "@/lib/dokploy";
import { ENGINE_META, newerVersions, POSTGRES_KEEPS_ITS_VERSION } from "@/lib/engines";
import { parseImageReference } from "@/lib/image-ref";
import { newestDeployment } from "@/lib/deployment-commit";
import { isServiceTransitioning, resolveLastDeployLabel, serviceAccent, serviceLabel } from "@/lib/service-meta";
import { resolveServiceLogo, useTemplateLogos } from "@/lib/service-logo";
import { ServiceLogo } from "@/components/canvas/ServiceNode";
import { lifecycleAction, updateDatabaseAction } from "@/lib/client-actions";
import { StatusBadge } from "@/components/StatusBadge";
import { PanelErrorBoundary } from "@/components/PanelErrorBoundary";
import { VariablesTab } from "@/components/service/VariablesTab";
import { PendingChangesBanner } from "@/components/service/PendingChangesBanner";
import { BackupsTab } from "@/components/service/BackupsTab";
import { VolumesTab } from "@/components/service/VolumesTab";
import { MetricsTab } from "@/components/service/MetricsTab";
import { LogsTab } from "@/components/service/LogsTab";
import { DeploymentDrawer } from "@/components/service/DeploymentDrawer";
import { ConsoleTab } from "@/components/service/ConsoleTab";
import { DataTab } from "@/components/service/DataTab";
import { DeploymentCommitInfo } from "@/components/service/DeploymentCommitInfo";
import { ServiceNotes } from "@/components/service/ServiceNotes";
import { inferNodeRole } from "@/lib/canvas-node-roles";
import { ImageUpdatePanel } from "@/components/service/ImageUpdatePanel";
import { CopyLinkButton } from "@/components/service/CopyLinkButton";
import { ConnectTab } from "@/components/service/ConnectTab";
import {
  AppOverviewTab,
  AppBuildTab,
  AppDeployTab,
  AppSettingsTab,
  DeploymentsTab,
  DeploymentHistory,
  SchedulesTab,
} from "@/components/service/AppTabs";
import { PortConflictWarning, type PortConflictProps } from "@/components/service/PortConflictWarning";
import { getPortWarnings, isValidPort } from "@/lib/port-conflicts";
import { AppHttpSettings, NetworkingTab } from "@/components/service/networking";
import {
  ComposeOverviewTab,
  ComposeEditorTab,
  ComposeDomainsTab,
  ComposeSettingsTab,
} from "@/components/service/ComposeTabs";
import {
  inputCls,
  Field,
  Info,
  LifecycleButtons,
  SaveRow,
  DangerZone,
  useLifecycle,
  useFormValues,
  useSavedFlash,
} from "@/components/service/primitives";
import { cn } from "@/lib/utils";
import { nextTabIndex } from "@/lib/tab-navigation";
import { ResourceSettings } from "@/components/service/ResourceSettings";
import { resourceInputs } from "@/lib/resource-limits";
import { ServiceOpenLink } from "./ServiceOpenLink";
import { ServiceWireDiagram } from "./ServiceWireDiagram";
import type { ServiceWireInputs } from "@/lib/service-wire-diagram";
import { DiagnosisCard } from "@/components/service/DiagnosisCard";
import { RuntimePortDiagnosisCard } from "@/components/service/RuntimePortDiagnosisCard";
import { getServiceTabs, type TabId } from "@/lib/deeplink";

const TAB_META: Record<TabId, { label: string; icon: React.ReactNode }> = {
  overview: { label: "Overview", icon: <SlidersHorizontal className="size-4" /> },
  connect: { label: "Connect", icon: <Plug className="size-4" /> },
  variables: { label: "Variables", icon: <KeyRound className="size-4" /> },
  data: { label: "Data", icon: <Table2 className="size-4" /> },
  deploy: { label: "Deploy", icon: <Server className="size-4" /> },
  build: { label: "Build", icon: <Hammer className="size-4" /> },
  domains: { label: "Networking", icon: <Globe className="size-4" /> },
  deployments: { label: "Deploys", icon: <Rocket className="size-4" /> },
  schedules: { label: "Schedules", icon: <Clock className="size-4" /> },
  editor: { label: "Compose", icon: <FileCode className="size-4" /> },
  volumes: { label: "Volumes & mounts", icon: <HardDrive className="size-4" /> },
  metrics: { label: "Metrics", icon: <Cpu className="size-4" /> },
  logs: { label: "Logs", icon: <ScrollText className="size-4" /> },
  console: { label: "Console", icon: <TerminalSquare className="size-4" /> },
  backups: { label: "Backups", icon: <Archive className="size-4" /> },
  settings: { label: "Settings", icon: <Settings2 className="size-4" /> },
};
/**
 * Resizable-drawer width, persisted per browser.
 *
 * The drawer is docked to the right, so its width is driven by dragging the
 * LEFT edge: drag the handle left → wider, right → narrower. The default
 * (`DEFAULT_WIDTH`) matches the old fixed `max-w-xl` (36rem / 576px) so nothing
 * shifts for users who never resize. Width is clamped to [MIN_WIDTH, 90vw] and
 * the upper bound tracks the viewport, so the drawer stays usable on small
 * windows (where 90vw can fall below MIN_WIDTH, the viewport cap wins).
 */
const DRAWER_WIDTH_KEY = "switchyard:drawer-width";
const DEFAULT_WIDTH = 576; // 36rem, == the previous max-w-xl
const MIN_WIDTH = 360;
const WIDTH_STEP = 24; // keyboard arrow increment (px)
const WIDTH_STEP_LARGE = 96; // PageUp/PageDown increment (px)

/** Largest allowed width for the current viewport (90vw). */
function maxDrawerWidth(): number {
  if (typeof window === "undefined") return DEFAULT_WIDTH;
  return Math.round(window.innerWidth * 0.9);
}

/** Clamp to [min(MIN_WIDTH, 90vw), 90vw] — the viewport cap wins on tiny windows. */
function clampWidth(w: number): number {
  const max = maxDrawerWidth();
  const min = Math.min(MIN_WIDTH, max);
  return Math.round(Math.min(Math.max(w, min), max));
}

function loadWidth(): number {
  if (typeof window === "undefined") return DEFAULT_WIDTH;
  try {
    const raw = localStorage.getItem(DRAWER_WIDTH_KEY);
    if (raw == null) return DEFAULT_WIDTH;
    const n = Number(raw);
    return Number.isFinite(n) ? clampWidth(n) : DEFAULT_WIDTH;
  } catch {
    return DEFAULT_WIDTH;
  }
}

function saveWidth(w: number) {
  try {
    localStorage.setItem(DRAWER_WIDTH_KEY, String(w));
  } catch {
    /* ignore (private mode / disabled storage) */
  }
}

/** State + persistence for the drawer width. */
function useDrawerWidth() {
  const [width, setWidth] = useState<number>(() => loadWidth());

  const apply = useCallback((next: number) => {
    const clamped = clampWidth(next);
    setWidth(clamped);
    saveWidth(clamped);
    return clamped;
  }, []);

  const reset = useCallback(() => apply(DEFAULT_WIDTH), [apply]);

  // Keep the drawer within 90vw when the window shrinks. Only the live value is
  // re-clamped (not persisted), so restoring the window keeps the user's pick.
  useEffect(() => {
    const onResize = () => setWidth((w) => clampWidth(w));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  return { width, apply, reset };
}

/**
 * Drag handle on the drawer's left edge. Pointer-drag resizes; it is also a
 * focusable `separator` so keyboard users can resize with the arrow keys
 * (Left/Up = wider, Right/Down = narrower, Home = min, End = max, PageUp/Down =
 * big step). Double-click / Enter / Space resets to the default width. The
 * live width is mirrored into aria-valuenow so assistive tech announces it.
 */
function ResizeHandle({
  width,
  apply,
  reset,
}: {
  width: number;
  apply: (n: number) => number;
  reset: () => void;
}) {
  const dragging = useRef(false);
  const start = useRef({ x: 0, w: 0 });

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    // Only the primary button drags; ignore right/middle clicks.
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragging.current = true;
    start.current = { x: e.clientX, w: width };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    // Drawer is right-docked: leftward drag (smaller clientX) → wider.
    apply(start.current.w + (start.current.x - e.clientX));
  };

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    dragging.current = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* pointer already released */
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    let handled = true;
    switch (e.key) {
      case "ArrowLeft":
      case "ArrowUp":
        apply(width + WIDTH_STEP);
        break;
      case "ArrowRight":
      case "ArrowDown":
        apply(width - WIDTH_STEP);
        break;
      case "PageUp":
        apply(width + WIDTH_STEP_LARGE);
        break;
      case "PageDown":
        apply(width - WIDTH_STEP_LARGE);
        break;
      case "Home":
        apply(MIN_WIDTH);
        break;
      case "End":
        apply(maxDrawerWidth());
        break;
      case "Enter":
      case " ":
        reset();
        break;
      default:
        handled = false;
    }
    if (handled) e.preventDefault();
  };

  const max = maxDrawerWidth();
  const min = Math.min(MIN_WIDTH, max);

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize panel (arrow keys resize, double-click resets)"
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={reset}
      onKeyDown={onKeyDown}
      className="group absolute inset-y-0 left-0 z-10 hidden w-2 -translate-x-1/2 cursor-col-resize touch-none items-center justify-center outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-brand)]/60 sm:flex"
    >
      {/* Visible grip: subtle by default, brightens on hover/focus. */}
      <span
        aria-hidden
        className="h-16 w-1 rounded-full bg-[var(--color-border-strong)] transition-colors group-hover:bg-[var(--color-brand)] group-focus-visible:bg-[var(--color-brand)]"
      />
    </div>
  );
}

export function ServiceDrawer({
  service, services, graph, aiNodes, wires, onSelectService, tab, sessionKey, deploymentId, onTabChange, onClose, onDuplicate,
}: PortConflictProps & Pick<ServiceWireInputs, "graph" | "aiNodes" | "wires"> & {
  service: Service | null;
  tab: TabId;
  sessionKey: string | null;
  deploymentId?: string | null;
  onTabChange: (tab: TabId) => void;
  onClose: () => void;
  onDuplicate: (service: Service) => void;
}) {
  const titleId = useId();
  const { width, apply: applyWidth, reset: resetWidth } = useDrawerWidth();
  const tabs = service ? getServiceTabs(service) : [];
  const [selectedDeploymentId, setSelectedDeploymentId] = useState<string | null>(deploymentId ?? null);
  const target = service ? JSON.stringify([service.id, deploymentId, sessionKey]) : null;
  const [shownTarget, setShownTarget] = useState(target);
  if (target !== shownTarget) {
    setShownTarget(target);
    setSelectedDeploymentId(deploymentId ?? null);
  }
  const latestDeployment = service && service.kind !== "database"
    ? newestDeployment(service.deployments)
    : undefined;
  function openTab(target: TabId) {
    onTabChange(target);
    document.getElementById(`drawer-tab-${target}`)?.focus();
  }
  const addDomain = () => openTab("domains");
  const connections = service && graph && tab === "overview" && (
    <ServiceWireDiagram
      service={service} services={services} graph={graph} aiNodes={aiNodes} wires={wires}
      onSelectService={onSelectService} onConnect={service.kind === "database" ? () => openTab("connect") : addDomain}
    />
  );

  return (
    <AnimatePresence>
      {service && sessionKey && (
        <>
          <motion.div
            className="fixed inset-0 z-40 bg-black/50 backdrop-blur-sm"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
          />
          <ServiceFocusPanel
            onClose={onClose}
            role="dialog"
            data-service-drawer=""
            aria-modal="true"
            aria-labelledby={titleId}
            initial={{ x: "100%" }}
            animate={{ x: 0 }}
            exit={{ x: "100%" }}
            transition={{ ...reveal, duration: panelDurationMs / 1000 }}
            // Width is a layout property; the slide-in animates `x` (transform),
            // so resizing and the framer-motion animation never fight. Phones
            // use the full viewport; larger screens retain the resizable width.
            style={{ "--drawer-width": `${width}px` } as CSSProperties}
            className="fixed inset-y-0 right-0 z-50 flex w-full min-w-0 flex-col border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] shadow-2xl max-lg:[&_a]:min-h-10 max-lg:[&_button]:min-h-10 max-lg:[&_button]:min-w-10 max-lg:[&_input:not([type=checkbox])]:min-h-10 max-lg:[&_select]:min-h-10 sm:w-[var(--drawer-width)] sm:max-w-[90vw] sm:border-l"
          >
            <ResizeHandle width={width} apply={applyWidth} reset={resetWidth} />
            <DirtyGuardScope key={`header-${sessionKey}`} scope={sessionKey}>
              <Header service={service} onClose={onClose} onDuplicate={() => onDuplicate(service)} titleId={titleId} />
            </DirtyGuardScope>
            <PendingChangesBanner service={service} className="mx-4 my-3 shrink-0" />
            <motion.nav
              layoutScroll
              role="tablist"
              aria-label="Service sections"
              onKeyDown={(e) => {
                const next = nextTabIndex(e.key, tabs.indexOf(tab), tabs.length);
                if (next === null) return;
                e.preventDefault();
                onTabChange(tabs[next]);
                const el = e.currentTarget.querySelector<HTMLElement>(
                  `#drawer-tab-${tabs[next]}`
                );
                el?.focus();
              }}
              className="flex shrink-0 gap-1 overflow-x-auto border-b border-[var(--color-border)] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] [scrollbar-width:thin]"
            >
              {tabs.map((id) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  id={`drawer-tab-${id}`}
                  aria-selected={tab === id}
                  aria-controls="drawer-tabpanel"
                  tabIndex={tab === id ? 0 : -1}
                  onClick={() => onTabChange(id)}
                  className={cn(
                    "relative flex shrink-0 items-center gap-1.5 whitespace-nowrap px-3 py-3 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand",
                    tab === id
                      ? "text-fg"
                      : "text-fg-muted hover:text-fg"
                  )}
                >
                  {TAB_META[id].icon}
                  {TAB_META[id].label}
                  {tab === id && <TabIndicator group={titleId} />}
                </button>
              ))}
            </motion.nav>

            <DirtyGuardScope key={sessionKey} scope={sessionKey}>
            <PanelErrorBoundary
              key={`${service.kind}:${service.id}:${tab}`}
              id="drawer-tabpanel"
              role="tabpanel"
              aria-labelledby={`drawer-tab-${tab}`}
              tabIndex={0}
              className="min-h-0 min-w-0 flex-1 overflow-auto p-4 pb-[max(1rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] sm:p-5 sm:pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:pl-[max(1.25rem,env(safe-area-inset-left))] sm:pr-[max(1.25rem,env(safe-area-inset-right))]"
            >
              {tab === "overview" && service.kind === "application" && service.domains.length > 0 &&
                (service.runtime?.running ?? 0) > 0 && !isServiceTransitioning(service.status, service.runtime, service) && (
                <RuntimePortDiagnosisCard
                  key={service.id}
                  applicationId={service.id}
                  domainRevision={service.domains.map((domain) => `${domain.domainId}:${domain.port}`).join(",")}
                  domainHosts={Object.fromEntries(service.domains.map((domain) => [domain.domainId, domain.host]))}
                />
              )}
              {tab === "overview" && service.kind !== "database" && latestDeployment?.status === "error" && (
                <div className="mb-5">
                  <DiagnosisCard
                    key={latestDeployment.deploymentId}
                    deploymentId={latestDeployment.deploymentId}
                    serviceKind={service.kind}
                    onNavigate={openTab}
                  />
                </div>
              )}
              {tab === "overview" &&
                (service.kind === "database" ? (
                  <OverviewTab db={service}>{connections}</OverviewTab>
                ) : service.kind === "compose" ? (
                  <ComposeOverviewTab compose={service} onAddDomain={addDomain}>{connections}</ComposeOverviewTab>
                ) : (
                  <AppOverviewTab app={service} onAddDomain={addDomain}>{connections}</AppOverviewTab>
                ))}
              {tab === "overview" && (service.kind !== "application" || service.sourceType === "docker") && (
                <ImageUpdatePanel
                  key={`${service.kind}:${service.id}:${service.dockerImage}`}
                  kind={service.kind}
                  id={service.id}
                  image={service.dockerImage}
                />
              )}
              {tab === "connect" && service.kind === "database" && <ConnectTab key={service.id} db={service} />}
              {tab === "variables" && <VariablesTab key={`${service.kind}:${service.id}`} service={service} />}
              {tab === "data" && <DataTab key={service.id} service={service} />}
              {tab === "deploy" && service.kind === "application" && <AppDeployTab key={service.id} app={service} />}
              {tab === "build" && service.kind === "application" && <AppBuildTab key={service.id} app={service} />}
              {tab === "domains" && service.kind === "application" && (
                <NetworkingTab app={service} services={services} onSelectService={onSelectService} />
              )}
              {tab === "domains" && service.kind === "compose" && (
                <ComposeDomainsTab compose={service} />
              )}
              {tab === "deployments" && service.kind === "application" && (
                <DeploymentsTab key={service.id} app={service} onNavigate={openTab} onOpenDeployment={setSelectedDeploymentId} />
              )}
              {tab === "deployments" && service.kind === "compose" && (
                <DeploymentHistory deployments={service.deployments} runtime={service.runtime} serviceId={service.id} busy={isServiceTransitioning(service.status, service.runtime, service)} serviceKind="compose" onNavigate={openTab} onOpenDeployment={setSelectedDeploymentId} />
              )}
              {tab === "schedules" && service.kind === "application" && (
                <SchedulesTab app={service} />
              )}
              {tab === "editor" && service.kind === "compose" && (
                <ComposeEditorTab key={service.id} compose={service} services={services} onSelectService={onSelectService} />
              )}
              {tab === "volumes" && <VolumesTab key={service.id} service={service} />}
              {tab === "metrics" && <MetricsTab key={service.appName} appName={service.appName} active />}
              {tab === "logs" && <LogsTab key={service.appName} appName={service.appName} active={!selectedDeploymentId} />}
              {tab === "console" && <ConsoleTab key={service.appName} appName={service.appName} />}
              {tab === "backups" && service.kind === "database" && <BackupsTab db={service} />}
              {tab === "settings" &&
                (service.kind === "database" ? (
                  <SettingsTab db={service} services={services} onSelectService={onSelectService} onClose={onClose} />
                ) : service.kind === "compose" ? (
                  <ComposeSettingsTab compose={service} onClose={onClose} />
                ) : (
                  <div className="space-y-5">
                    <AppHttpSettings key={service.id} app={service} />
                    <AppSettingsTab app={service} onClose={onClose} />
                  </div>
                ))}
            </PanelErrorBoundary>
            </DirtyGuardScope>
          </ServiceFocusPanel>
          {selectedDeploymentId && (
            <DeploymentDrawer
              key={`${service.id}:${selectedDeploymentId}`}
              service={service}
              deploymentId={selectedDeploymentId}
              initialTab={selectedDeploymentId === deploymentId ? 1 : 0}
              onClose={() => setSelectedDeploymentId(null)}
            />
          )}
        </>
      )}
    </AnimatePresence>
  );
}

/** Keep the focus trap mounted for exactly the animated panel's lifetime. */
function ServiceFocusPanel({ onClose, ...props }: { onClose: () => void } & React.ComponentProps<typeof motion.div>) {
  const ref = useDialogFocus<HTMLDivElement>(onClose);
  return <motion.div {...props} ref={ref} />;
}

function Header({
  service,
  onClose,
  onDuplicate,
  titleId,
}: {
  service: Service;
  onClose: () => void;
  onDuplicate: () => void;
  titleId: string;
}) {
  const accent = serviceAccent(service);
  const logos = useTemplateLogos();
  const latest = newestDeployment(service.deployments ?? []);
  const lastDeploy = resolveLastDeployLabel(service.status, service);
  return (
    <div className="@container grid max-h-[45dvh] shrink-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 overflow-y-auto border-b border-[var(--color-border)] p-4 pt-[max(1rem,env(safe-area-inset-top))] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))]">
      <div className="flex min-w-0 items-start gap-3">
        <ServiceLogo
          service={service}
          logo={resolveServiceLogo(service, logos)}
          accent={accent}
          size="size-11"
          rounded="rounded-xl"
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h2 id={titleId} className="min-w-0 truncate font-semibold" title={service.name}>
              {service.name}
            </h2>
            <StatusBadge status={service.status} runtime={service.runtime} service={service} />
          </div>
          <div className="break-words text-xs text-[var(--color-fg-muted)]">
            {serviceLabel(service)} · {service.projectName} / {service.environmentName}
          </div>
          {lastDeploy && <div className="text-[11px] text-[var(--color-fg-subtle)]">{`Last deploy: ${lastDeploy}`}</div>}
          <DeploymentCommitInfo commit={latest?.commit ?? null} />
        </div>
      </div>
      <div className="grid grid-flow-col items-center justify-items-end gap-2 @max-[28rem]:max-w-36 @max-[28rem]:grid-rows-2 @max-[28rem]:gap-1">
        <ServiceOpenLink service={service} compact />
        <CopyLinkButton key={service.id} />
        <button
          type="button"
          onClick={onDuplicate}
          aria-label="Duplicate service"
          title="Duplicate service"
          className="grid place-items-center rounded-md p-1 text-[var(--color-fg-subtle)] hover:bg-[var(--color-surface)] hover:text-[var(--color-fg)]"
        >
          <Copy className="size-4" />
        </button>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close service details"
          className="flex shrink-0 items-center justify-center rounded-md p-1 text-[var(--color-fg-subtle)] hover:bg-[var(--color-surface)] hover:text-[var(--color-fg)]"
        >
          <X className="size-4" />
        </button>
      </div>
      <div className="col-span-2 min-w-0 pl-14">
        <ServiceNotes key={service.id} id={service.id} description={service.description} inferredRole={inferNodeRole(service)} />
      </div>
    </div>
  );
}

const useDbLifecycle = (db: Database) =>
  useLifecycle((action) => lifecycleAction(db.engine, db.id, action));

function OverviewTab({ db, children }: { db: Database; children: React.ReactNode }) {
  const meta = ENGINE_META[db.engine];
  const { pending, error, run } = useDbLifecycle(db);
  const resources = resourceInputs(db);

  return (
    <div className="space-y-5">
      <LifecycleButtons status={db.status} runtime={db.runtime} service={db} pending={pending} error={error} run={run} />
      {children}

      <div className="grid grid-cols-2 gap-3">
        <Info label="Image" value={db.dockerImage ?? "—"} mono />
        <Info label="Internal port" value={String(meta.defaultPort)} />
        <Info label="Replicas" value={String(db.replicas ?? 1)} />
        <Info label="Database" value={db.databaseName ?? "—"} mono />
        <Info label="User" value={db.databaseUser ?? "—"} mono />
        <Info
          label="Resources"
          value={
            resources.cpuLimit || resources.memoryLimit
              ? `${resources.cpuLimit || "∞"} CPU · ${resources.memoryLimit || "unlimited memory"}`
              : "unlimited"
          }
        />
      </div>
    </div>
  );
}

function SettingsTab({ db, services, onSelectService, onClose }: PortConflictProps & { db: Database; onClose: () => void }) {
  const meta = ENGINE_META[db.engine];
  const currentVersion = parseImageReference(db.dockerImage ?? "")?.tag ?? meta.versions[0];

  const { values: { name, version, port }, stored, edit, keep } = useFormValues({
    name: db.name, version: currentVersion, port: db.externalPort != null ? String(db.externalPort) : "",
  });
  const [saving, startSave] = useTransition();
  const [saved, flashSaved] = useSavedFlash();
  const [saveError, setSaveError] = useState<string | null>(null);
  const renamed = name.trim() !== stored.name.trim();
  const portChanged = port !== stored.port;
  const validPort = !port || isValidPort(Number(port));
  const warnings = getPortWarnings(services, db.id, portChanged && port ? [{ port: Number(port), protocol: "tcp" }] : []);

  const dirty = renamed || version !== stored.version || portChanged;
  useDirtyGuard("Settings", dirty);

  function save() {
    if (!validPort) return;
    setSaveError(null);
    const patch: DatabasePatch = {};
    if (renamed) patch.name = name.trim();
    if (version !== stored.version) patch.dockerImage = `${meta.image}:${version}`;
    if (portChanged)
      patch.externalPort = port ? Number(port) : null;
    startSave(async () => {
      const res = await updateDatabaseAction(db.engine, db.id, patch);
      if (res.ok) {
        keep({ name: name.trim(), version, port });
        flashSaved();
      } else setSaveError(res.error);
    });
  }

  return (
    <div className="space-y-5">
      <div className="space-y-3">
        <Field label="Name">
          <input value={name} onChange={(e) => edit({ name: e.target.value })} className={inputCls} />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Version" hint={db.engine === "postgres" ? undefined : "only newer ones, redeploys"}>
            {db.engine === "postgres" ? (
              <input value={db.dockerImage ?? "—"} disabled className={cn(inputCls, "cursor-not-allowed opacity-60")} />
            ) : (
              <select value={version} onChange={(e) => edit({ version: e.target.value })} className={inputCls}>
                <option value={currentVersion}>{db.dockerImage ?? `${meta.image}:${currentVersion}`}</option>
                {newerVersions(db.engine, currentVersion).map((v) => (
                  <option key={v} value={v}>
                    {meta.image}:{v}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label="External port" hint="blank = internal only">
            <input
              value={port}
              onChange={(e) => edit({ port: e.target.value.replace(/[^0-9]/g, "") })}
              placeholder="—"
              className={inputCls}
            />
          </Field>
        </div>
        {db.engine === "postgres" && <p className="text-xs text-[var(--color-fg-subtle)]">{POSTGRES_KEEPS_ITS_VERSION}</p>}
        <PortConflictWarning warnings={warnings} onSelectService={onSelectService} />
        {!validPort && <p role="alert" className="text-xs text-[var(--color-danger)]">Use a port from 1 to 65535, or leave it blank.</p>}
        <SaveRow saving={saving} saved={saved} error={saveError} disabled={!dirty || !validPort} onSave={save} label={warnings.length ? "Save anyway" : "Save changes"} />
      </div>

      <ResourceSettings key={db.id} service={db} />

      <Info label="App name" value={db.appName} mono />
      <Info label="Created" value={db.createdAt ? new Date(db.createdAt).toLocaleString() : "—"} />

      <DangerZone
        service={db}
        message="Destroying removes the service and its container."
        onDeleted={onClose}
      />
    </div>
  );
}
