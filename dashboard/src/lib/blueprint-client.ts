import { ApiError, apiFetch } from "./api-client";
import type { AiScope } from "./ai-node";
import type { ApplyResult, Blueprint, BlueprintEvent, BlueprintPreview, InputValue, StepResult } from "./blueprint/types";
import { placeCanvasGroup } from "./canvas-layout-actions";
import { refreshWorkspace } from "./workspace-refresh";

export type BlueprintInputs = Record<string, InputValue>;
export interface BlueprintAiTarget extends AiScope { aiNodeId: string }
export interface DashboardBlueprintPreview extends BlueprintPreview {
  aiInputs?: Record<string, string>;
  canApply: boolean;
}
export interface DeploymentOptions extends AiScope {
  aiNodeId?: string;
  autoDeploy: boolean;
  inputs: BlueprintInputs;
}

export async function previewBlueprint(
  source: ({ prompt: string; llm?: { url: string; model?: string } } | { blueprint: Blueprint | string; inputs?: BlueprintInputs }) & Partial<BlueprintAiTarget>,
  signal?: AbortSignal,
): Promise<DashboardBlueprintPreview> {
  const response = await apiFetch("prompt" in source ? "/api/blueprints/generate" : "/api/blueprints/plan", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(source),
    signal,
  });
  const preview = await response.json() as DashboardBlueprintPreview;
  if (typeof preview?.canApply !== "boolean") {
    throw new ApiError("Could not confirm workspace permissions. Refresh and try again.", 503, "unavailable");
  }
  return preview;
}

export async function deployBlueprint(
  blueprint: Blueprint,
  options: DeploymentOptions,
  onStep: (step: StepResult) => void,
): Promise<ApplyResult> {
  try {
    const response = await apiFetch("/api/blueprints/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" },
      body: JSON.stringify({ blueprint, ...options }),
    });
    const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
    if (reader) {
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        buffer += value ?? "";
        const lines = buffer.split("\n");
        buffer = done ? "" : lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const event = JSON.parse(line) as BlueprintEvent;
          if (event.type === "step") onStep(event.step);
          if (event.type === "done") {
            // Positions are browser-local. Preserve other projects and prior drags.
            placeCanvasGroup(event.result.positions);
            return event.result;
          }
        }
        if (done) break;
      }
    }
    throw new Error("Incomplete deployment stream");
  } finally {
    // Even with a broken connection, some of the resources might have been created.
    void refreshWorkspace();
  }
}
