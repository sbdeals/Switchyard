"use client";

import { useEffect, useEffectEvent } from "react";
import { decodeAiPlan, type AiPlan } from "@/lib/ai-nodes/catalog";
import { readTool, workspaceTools, projectTargets, type ProjectTarget, type ProjectTool, type WorkspaceTool } from "@/lib/platform/commands";
import type { ProjectNode } from "@/lib/dokploy";
import { useDialogFocus } from "@/components/use-focus-trap";

// Tool pages cannot know which projects, services or permissions are available.
// Resolve in the workspace once, after hydration. Do not replay on Back or reload.
export function WorkspaceHandoff({ onOpen, waitForModels }: {
  onOpen: (tool: WorkspaceTool, plan?: AiPlan) => void;
  waitForModels: boolean;
}) {
  const open = useEffectEvent(onOpen);
  useEffect(() => {
    const url = new URL(window.location.href);
    const tool = readTool(url.searchParams);
    if (!tool || (waitForModels && ["ai", "flowprint", "fit"].includes(tool))) return;
    const plan = tool === "ai" ? decodeAiPlan(url.searchParams.get("plan")) : undefined;
    url.searchParams.delete("tool");
    if (tool === "ai") url.searchParams.delete("plan");
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    // Never interrupt a dialog opened while waiting for access checks.
    if (!document.querySelector('[aria-modal="true"]')) open(tool, plan);
  }, [waitForModels]);
  return null;
}

export function ProjectDestination({ projects, tool, onSelect, onClose }: {
  projects: ProjectNode[];
  tool: ProjectTool;
  onSelect: (target?: ProjectTarget) => void;
  onClose: () => void;
}) {
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);
  const options = projectTargets(projects, tool);
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/50 p-4 backdrop-blur-sm" onClick={event => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="project-destination" className="sy-card sy-enter max-h-[80dvh] w-full max-w-sm space-y-3 overflow-auto">
        <h2 id="project-destination" className="font-semibold">{workspaceTools.find(([id]) => id === tool)?.[1]}</h2>
        {options.length ? <>
          <p className="sy-muted">Choose {tool === "duplicate-environment" ? "an environment" : "a project"} to continue.</p>
          {options.map(({ name, target }) => (
            <button type="button" key={JSON.stringify(target)} onClick={() => onSelect(target)} className="sy-button w-full">{name}</button>
          ))}
        </> : <>
          <p className="sy-muted">{tool === "compare" ? "You need two environments in the same project to compare them." : "Create a project with an environment first."}</p>
          <button type="button" className="sy-primary" onClick={() => onSelect()}>Manage projects</button>
        </>}
        <button type="button" className="sy-button w-full" onClick={onClose}>Cancel</button>
      </div>
    </div>
  );
}
