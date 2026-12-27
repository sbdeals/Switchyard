import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api-client";
import type { ProjectNode, Service } from "@/lib/dokploy";
import type { ServiceWire } from "@/lib/wire-bus/types";
import { isRecord, isWireId } from "@/lib/wire-bus/validation";

const empty: readonly ServiceWire[] = [];

/** The projects array changes once per full workspace poll. */
export function useServiceWires(
  service: Pick<Service, "id" | "projectId" | "environmentId"> | null,
  projects: readonly ProjectNode[],
): readonly ServiceWire[] {
  const { id, projectId, environmentId } = service ?? {};
  const query = isWireId(id) && isWireId(projectId) && isWireId(environmentId) &&
    projects.some(p => p.projectId === projectId && p.environments.some(e => e.environmentId === environmentId))
    ? new URLSearchParams({ projectId, environmentId, connectionsFor: id }).toString() : null;
  const [snapshot, setSnapshot] = useState<{ query: string; wires: ServiceWire[] } | null>(null);
  // A closed or unauthorized drawer must also forget its previous connections.
  if (snapshot && snapshot.query !== query) setSnapshot(null);

  useEffect(() => {
    if (!query || !projectId || !environmentId || document.hidden) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    const load = async () => {
      const response = await apiFetch(`/api/wires/traces?${query}`, { cache: "no-store", signal });
      const data: unknown = await response.json();
      if (!isRecord(data) || !Array.isArray(data.wires)) throw new Error("Invalid wire response");
      const wires: ServiceWire[] = [];
      for (const wire of data.wires) {
        if (!isRecord(wire) || wire.projectId !== projectId || wire.environmentId !== environmentId) continue;
        const { source, target, topic } = wire;
        if (source === target || (source !== id && target !== id)) continue;
        if (isWireId(source) && isWireId(target) && isWireId(topic)) {
          wires.push({ projectId, environmentId, source, target, topic });
        }
      }
      if (!signal.aborted) setSnapshot({ query, wires });
    };
    void load().catch(() => {
      if (!controller.signal.aborted) setSnapshot(null);
    });
    return () => controller.abort();
  }, [query, id, projectId, environmentId, projects]);
  return snapshot?.query === query ? snapshot.wires : empty;
}
