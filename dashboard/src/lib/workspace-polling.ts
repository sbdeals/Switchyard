import type { ProjectNode, Service } from "./dokploy";
import type { ServiceReferenceGraph } from "./service-references";
import type { ServiceLifecycleEvent } from "./service-lifecycle";
import { newestDeployment } from "./deployment-commit";
import { pollingDelay, serviceNeedsFastRefresh } from "./deploy-polling";
import { resolveRuntimeHealth } from "./service-meta";
import { ambiguousRuntimeNames } from "./context-graph/ownership";

export interface WorkspaceData {
  services: Service[];
  projects: ProjectNode[];
  graph: ServiceReferenceGraph;
}
export interface ServiceSnapshot {
  services: Service[];
  serviceIds: string[];
}
interface PendingAction {
  event: ServiceLifecycleEvent;
  acceptedAt?: number;
  deploymentId?: string;
  observedBusy: boolean;
  /** When this tab first saw the new deployment finished. */
  finishedAt?: number;
}
const BACKGROUND_MS = 20_000;
// If an accepted action never becomes observable, return to server truth.
// A deployment still reported running/queued continues polling independently.
const ACTION_TIMEOUT_MS = 120_000;
// How long a finished deployment waits for its app to be up. After that the
// real state is shown: the app may crash at every start.
const START_TIMEOUT_MS = 15_000;
const terminal = (status?: string) => !!status && ["done", "error", "failed", "cancelled", "canceled"].includes(status);

export function mergeServiceSnapshot(current: WorkspaceData, next: ServiceSnapshot): WorkspaceData {
  const requested = new Set(next.serviceIds);
  const updates = new Map(next.services.map((service) => [service.id, service]));
  const services = current.services.flatMap((service) => {
    if (!requested.has(service.id)) return [service];
    const update = updates.get(service.id);
    updates.delete(service.id);
    return update ? [update] : [];
  });
  services.push(...updates.values());
  // A fast poll sees only the selected details. Recheck the name against
  // every visible owner, including names absent from Dokploy's compact tree.
  const conflicts = ambiguousRuntimeNames(services);
  const ids = new Set(services.map((service) => service.id));
  return { ...current, services: services.map(service =>
    conflicts.has(service.appName) ? { ...service, runtime: undefined, runtimeObservedAt: undefined } : service), graph: {
    edges: current.graph.edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target)),
    warnings: Object.fromEntries(Object.entries(current.graph.warnings).filter(([id]) => ids.has(id))),
  } };
}

/** Only a page load and the Projects dialog measure how much space the volumes use. Other refreshes keep it. */
function keepVolumeSizes(current: WorkspaceData, next: WorkspaceData): WorkspaceData {
  const sizes = new Map(current.projects.map((project) => [project.projectId, project.volumeSizeBytes]));
  return { ...next, projects: next.projects.map((project) => ({ volumeSizeBytes: sizes.get(project.projectId), ...project })) };
}

/** Timer/request owner shared by drawer, deployment history, grid and canvas. */
export function startWorkspacePolling(options: {
  initial: WorkspaceData;
  load: (serviceIds: string[] | null, signal: AbortSignal, volumes: boolean) => Promise<WorkspaceData | ServiceSnapshot>;
  onData: (snapshot: WorkspaceData) => void;
  onError: (error: unknown) => void;
  visible?: boolean;
  projectId?: string | null;
  selectedId?: string | null;
}) {
  let snapshot = options.initial;
  let visible = options.visible ?? true;
  let projectId = options.projectId ?? null;
  let selectedId = options.selectedId ?? null;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: AbortController | null = null;
  let queued = false;
  let forceFull = false;
  let revision = 0;
  let failures = 0;
  let attempts = 0;
  let lastFull = Date.now();
  // Those who asked for the current state, and whether one of them needs the size of the volumes.
  let asked: ((fetched: boolean) => void)[] = [];
  let volumes = false;
  let recheck = false;
  const pending = new Map<string, PendingAction>();
  const convergence = new Map<string, { deploymentId?: string; until: number }>();

  function replicasSettled(service: Service) {
    const runtime = service.runtime;
    // Remote/unobservable services should show Unverified immediately.
    if (!runtime) return true;
    if (runtime.desired === 0) return runtime.running === 0;
    if (runtime.desired === undefined && service.status === "idle") return true;
    // Compose has no desired count. Still watch its startup, including when
    // no containers have appeared yet or a health check is pending.
    return resolveRuntimeHealth(runtime) === "running"
      && (runtime.desired === undefined || runtime.running === runtime.desired);
  }
  function trackConvergence() {
    for (const service of snapshot.services) {
      const latest = newestDeployment(service.deployments ?? []);
      if ((latest?.status ?? service.status) !== "done" || replicasSettled(service)) {
        convergence.delete(service.id);
      } else if (!convergence.has(service.id) || convergence.get(service.id)?.deploymentId !== latest?.deploymentId) {
        convergence.set(service.id, { deploymentId: latest?.deploymentId, until: Date.now() + ACTION_TIMEOUT_MS });
      }
    }
    for (const id of convergence.keys()) {
      if (!snapshot.services.some((service) => service.id === id)) convergence.delete(id);
    }
  }
  trackConvergence();

  function data(): WorkspaceData {
    return { ...snapshot, services: snapshot.services.map((service) => {
      const action = pending.get(service.id);
      return action ? { ...service, pendingAction: action.event.action } : service;
    }) };
  }
  function scopedServices() {
    const validProject = snapshot.projects.some((project) => project.projectId === projectId) ? projectId : null;
    return data().services.filter((service) => validProject === null || service.projectId === validProject
      || service.id === selectedId || pending.has(service.id));
  }
  function fastServices() {
    return scopedServices().filter((service) => serviceNeedsFastRefresh(service)
      || (convergence.get(service.id)?.until ?? 0) > Date.now());
  }
  function fingerprint() {
    return JSON.stringify(fastServices().map((service) => [
      service.id, service.status, newestDeployment(service.deployments ?? []), service.runtime, service.pendingAction,
    ]));
  }
  function expireActions() {
    for (const [id, action] of pending) {
      if (action.acceptedAt !== undefined && Date.now() - action.acceptedAt >= ACTION_TIMEOUT_MS) pending.delete(id);
    }
  }
  function reconcile() {
    expireActions();
    for (const [id, action] of pending) {
      const service = snapshot.services.find((item) => item.id === id);
      // A server action's route props can arrive before its success event.
      if (action.acceptedAt === undefined) continue;
      if (!service) {
        pending.delete(id);
        continue;
      }
      const latest = newestDeployment(service.deployments ?? []);
      const busy = serviceNeedsFastRefresh(service);
      const observedBusy = action.observedBusy;
      action.observedBusy ||= busy;
      const elapsed = Date.now() - action.acceptedAt;
      const runtime = service.runtime;
      // A new failed/cancelled attempt must immediately stop masking its result.
      if ((latest?.deploymentId !== action.deploymentId || observedBusy) && terminal(latest?.status) && latest?.status !== "done") {
        pending.delete(id);
        continue;
      }
      let settled = false;
      switch (action.event.action) {
        case "stop":
          settled = runtime ? runtime.running === 0 && (runtime.desired === undefined || runtime.desired === 0) : service.status === "idle";
          break;
        case "start":
          settled = runtime ? resolveRuntimeHealth(runtime) === "running" : service.status === "done" && elapsed >= 5000;
          break;
        case "restart":
          // Restart endpoints may leave the previous deployment row unchanged.
          settled = !busy && (observedBusy || elapsed >= 10_000) && (runtime ? resolveRuntimeHealth(runtime) === "running" : service.status === "done");
          break;
        case "deploy":
        case "redeploy":
        case "rollback": {
          const finished = !busy && ((latest?.deploymentId !== action.deploymentId && terminal(latest?.status))
            || observedBusy || (!latest && elapsed >= 10_000 && terminal(service.status)));
          action.finishedAt = finished ? action.finishedAt ?? Date.now() : undefined;
          settled = finished && (replicasSettled(service) || Date.now() - action.finishedAt! >= START_TIMEOUT_MS);
          break;
        }
        case "delete":
          break;
      }
      if (settled) pending.delete(id);
    }
  }
  function clearTimer() { clearTimeout(timer); timer = undefined; }
  function answer(fetched: boolean) {
    const resolvers = asked;
    asked = [];
    volumes = false;
    resolvers.forEach((resolve) => resolve(fetched));
  }
  function schedule(immediate = false) {
    clearTimer();
    if (closed || !visible || active) return;
    const delay = pollingDelay(recheck || fastServices().length > 0, failures, attempts);
    const untilBackground = Math.max(0, BACKGROUND_MS - (Date.now() - lastFull));
    timer = setTimeout(() => void poll(), immediate || asked.length ? 0 : failures ? delay : Math.min(delay, untilBackground));
  }
  function invalidate() {
    revision++;
    active?.abort();
  }
  async function poll() {
    clearTimer();
    if (closed || !visible) return;
    if (active) { queued = true; return; }
    const ids = fastServices().map((service) => service.id);
    // Full snapshots also discover external deploys, creates and deletes.
    const serviceIds = forceFull || recheck || asked.length || !ids.length || ids.length > 100 || Date.now() - lastFull >= BACKGROUND_MS ? null : ids.slice(0, 100);
    forceFull = false;
    const controller = new AbortController();
    active = controller;
    const version = revision;
    const before = fingerprint();
    try {
      const next = await options.load(serviceIds, controller.signal, volumes);
      if (closed || controller.signal.aborted || version !== revision) return;
      snapshot = "serviceIds" in next ? mergeServiceSnapshot(snapshot, next) : keepVolumeSizes(snapshot, next);
      if (!("serviceIds" in next)) {
        lastFull = Date.now();
        // Dokploy starts a deployment a moment after the change that asked for it: look again soon.
        recheck = asked.length > 0;
      }
      reconcile();
      trackConvergence();
      failures = 0;
      attempts = before === fingerprint() ? Math.min(8, attempts + 1) : 0;
      options.onData(data());
      if (serviceIds === null) answer(true);
    } catch (error) {
      if (!closed && !controller.signal.aborted && version === revision) {
        failures = Math.min(8, failures + 1);
        // Keep forms and history mounted, but a failed refresh cannot keep
        // affirming the last poll's running state as a current observation.
        const stale = serviceIds && new Set(serviceIds);
        snapshot = { ...snapshot, services: snapshot.services.map(service =>
          service.runtime && (!stale || stale.has(service.id)) ? { ...service, runtime: undefined } : service) };
        expireActions();
        options.onData(data());
        options.onError(error);
        if (serviceIds === null) {
          recheck ||= asked.length > 0;
          answer(false);
        }
      }
    } finally {
      active = null;
      if (!closed) {
        const immediate = queued;
        queued = false;
        schedule(immediate);
      }
    }
  }

  schedule();
  return {
    lifecycle(event: ServiceLifecycleEvent) {
      if (closed) return;
      const previous = pending.get(event.serviceId);
      if (event.phase === "start") {
        const service = snapshot.services.find((item) => item.id === event.serviceId);
        pending.set(event.serviceId, { event,
          deploymentId: newestDeployment(service?.deployments ?? [])?.deploymentId, observedBusy: false });
      } else {
        if (previous?.event.requestId !== event.requestId) return;
        if (event.phase === "error") pending.delete(event.serviceId);
        else previous.acceptedAt = Date.now();
      }
      invalidate();
      attempts = 0;
      failures = 0;
      options.onData(data());
      if (event.phase === "start") schedule();
      else if (active) queued = true;
      else schedule(true);
    },
    /** Fetches everything again, no answer from before this call counts. */
    refresh(withVolumes = false): Promise<boolean> {
      if (closed) return Promise.resolve(false);
      volumes ||= withVolumes;
      const fetched = new Promise<boolean>((resolve) => asked.push(resolve));
      invalidate();
      attempts = 0;
      failures = 0;
      if (active) queued = true;
      else schedule(true);
      return fetched;
    },
    replace(next: WorkspaceData) {
      if (closed) return;
      invalidate();
      snapshot = next;
      trackConvergence();
      // Route payloads can have started before the latest poll. Reconcile once
      // immediately rather than letting an older payload reset the idle clock.
      // Pending actions still require a post-acknowledgement poll to settle.
      options.onData(data());
      if (active) queued = true;
      else schedule(true);
    },
    setScope(nextProjectId: string | null, nextSelectedId: string | null) {
      if (projectId === nextProjectId && selectedId === nextSelectedId) return;
      projectId = nextProjectId;
      selectedId = nextSelectedId;
      attempts = 0;
      schedule();
    },
    setVisible(value: boolean) {
      if (closed || visible === value) return;
      visible = value;
      clearTimer();
      if (!visible) { queued = false; invalidate(); }
      else {
        forceFull = true;
        if (active) queued = true;
        else schedule(true);
      }
    },
    close() {
      closed = true;
      queued = false;
      clearTimer();
      invalidate();
      pending.clear();
      answer(false);
    },
  };
}
