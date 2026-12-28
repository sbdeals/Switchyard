"use client";

import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import { useSearchParams } from "next/navigation";
import { subscribeServiceLifecycle } from "@/lib/service-lifecycle";
import { noticeSessionExpired, setSessionExpired } from "@/lib/session-expiry";
import { startWorkspacePolling, type ServiceSnapshot, type WorkspaceData } from "@/lib/workspace-polling";
import { offerWorkspaceRefresh } from "@/lib/workspace-refresh";

/** One snapshot feeds every surface without remounting an unsaved drawer. */
export function useWorkspacePolling(initial: WorkspaceData, projectId: string | null): WorkspaceData & { accessDenied: boolean } {
  const [accessDenied, setAccessDenied] = useState(false);
  // Server actions run inside async React transitions. An external store makes
  // optimistic status visible immediately instead of waiting for that transition.
  const [store] = useState(() => {
    let value = initial;
    const listeners = new Set<() => void>();
    return {
      getSnapshot: () => value,
      getServerSnapshot: () => initial,
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      publish(next: WorkspaceData) {
        value = next;
        listeners.forEach((listener) => listener());
      },
    };
  });
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);
  const poller = useRef<ReturnType<typeof startWorkspacePolling> | null>(null);
  const source = useRef(initial);
  const selectedId = useSearchParams().get("service");
  const current = useEffectEvent(() => ({ initial, projectId, selectedId }));

  useEffect(() => {
    const start = current();
    const polling = startWorkspacePolling({
      ...start,
      visible: document.visibilityState !== "hidden",
      async load(serviceIds, signal, volumes) {
        const query = new URLSearchParams(volumes ? { volumes: "1" } : undefined);
        serviceIds?.forEach((id) => query.append("serviceId", id));
        const response = await fetch(`/api/workspace?${query}`, { cache: "no-store", signal });
        signal.throwIfAborted();
        const expired = response.status === 401 || (response.redirected && new URL(response.url).pathname === "/login");
        // Drop tab-only recordings on access loss, independently of whether
        // the user dismisses the banner to keep editing an unsaved form.
        if (expired || response.status === 403) setAccessDenied(true);
        if (expired) {
          // Keep unsaved forms mounted, matching the shared action boundary.
          noticeSessionExpired();
          throw new Error("Session expired");
        }
        if (!response.ok) throw new Error("Workspace refresh failed");
        const next = await response.json() as WorkspaceData | ServiceSnapshot;
        if (!signal.aborted) {
          if (!serviceIds) setAccessDenied(false);
          setSessionExpired(false);
        }
        return next;
      },
      onData: store.publish,
      onError: () => { /* Retain the last successful snapshot during outages. */ },
    });
    poller.current = polling;
    const unsubscribe = subscribeServiceLifecycle((event) => polling.lifecycle(event));
    const takeBack = offerWorkspaceRefresh((volumes) => polling.refresh(volumes));
    const visibilityChanged = () => polling.setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", visibilityChanged);
    return () => {
      unsubscribe();
      takeBack();
      polling.close();
      poller.current = null;
      document.removeEventListener("visibilitychange", visibilityChanged);
    };
  }, [store]);

  // Accept the props of a reloaded page without restarting the request
  // owner or dropping pending transitions. Earlier poll responses are discarded.
  useEffect(() => {
    if (source.current.services === initial.services && source.current.projects === initial.projects && source.current.graph === initial.graph) return;
    source.current = { services: initial.services, projects: initial.projects, graph: initial.graph };
    poller.current?.replace(source.current);
  }, [initial.services, initial.projects, initial.graph]);
  useEffect(() => { poller.current?.setScope(projectId, selectedId); }, [projectId, selectedId]);
  return { ...snapshot, accessDenied };
}
