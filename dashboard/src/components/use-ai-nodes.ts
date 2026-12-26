import { useEffect, useRef, useState } from "react";
import { aiNodesUrl, type AiNode, type AiProbe } from "@/lib/ai-node";
import { ApiError, apiFetch } from "@/lib/api-client";
import type { ProjectNode } from "@/lib/dokploy";
import type { Point } from "@/lib/canvas-layout";

type AiList = { nodes: AiNode[]; canEdit: boolean };
const empty: AiList = { nodes: [], canEdit: false };
const PROBE_INTERVAL = 120_000;

/** A full workspace poll changes the projects array. Fast service polls don't.
 * Keep one list request per full poll, and bound automatic checks even when
 * there are many offline providers. Manual checks run from the inspector. */
export function useAiNodes(projects: ProjectNode[], currentProject: string | null, active: boolean) {
  const [data, setData] = useState(empty);
  const [issue, setIssue] = useState("");
  const attempted = useRef(new Map<string, number>());
  useEffect(() => {
    if (!active || !projects.length || document.hidden) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function refresh() {
      const response = await apiFetch("/api/ai-nodes", { cache: "no-store", signal });
      const list = await response.json() as AiList;
      if (signal.aborted) return;
      setData(list);
      setIssue("");
      if (!list.canEdit || document.hidden) return;

      const now = Date.now();
      const lastCheck = (node: AiNode) => Math.max(attempted.current.get(node.id) ?? 0,
        node.lastProbe ? Date.parse(node.lastProbe.checkedAt) : 0);
      const due = list.nodes.filter((node) =>
        (!currentProject || node.projectId === currentProject) && now - lastCheck(node) >= PROBE_INTERVAL
      ).sort((a, b) => lastCheck(a) - lastCheck(b)).slice(0, 2);
      await Promise.all(due.map(async (node) => {
        attempted.current.set(node.id, now);
        const response = await apiFetch(aiNodesUrl(node, node.id, "probe"), { method: "POST", signal });
        const lastProbe = await response.json() as AiProbe;
        if (!signal.aborted) setData((current) => ({
          ...current,
          nodes: current.nodes.map((n) => n.id === node.id ? { ...n, lastProbe } : n),
        }));
      }));
    }
    void refresh().catch((error) => {
      if (signal.aborted) return;
      if (error instanceof ApiError && [401, 403].includes(error.status)) setData(empty);
      setIssue("Could not refresh AI nodes. Try Refresh again.");
    });
    return () => controller.abort();
  }, [projects, currentProject, active]);

  function change(id: string, node: AiNode | null) {
    setData((current) => ({
      ...current,
      nodes: [...current.nodes.filter((n) => n.id !== id), ...(node ? [node] : [])],
    }));
  }

  async function move(node: AiNode, position: Point) {
    if (!data.canEdit) return;
    try {
      await apiFetch(aiNodesUrl(node, node.id), {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ position }),
      });
    } catch {
      setIssue("Could not save the AI node position on the server. Drag it again to retry.");
    }
  }
  return { ...data, issue, change, move };
}
