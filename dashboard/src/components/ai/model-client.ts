import { ApiError, apiFetch } from "@/lib/api-client";
import { containsSwitchyardCredential } from "@/lib/credential-pattern";
import { secureDashboardOrigin } from "@/lib/device-transport";
import type { AgentDriverId } from "@/lib/agent-runtime/types";
import type { ConnectionsView, Discovery, Endpoint, SavedModel } from "@/lib/ai-connections/types";
import type { Scan } from "./model-options";

export type ModelAction =
  | { action: "discover"; projectId?: string }
  | { action: "test"; id: AgentDriverId; projectId?: string }
  | { action: "select"; id: AgentDriverId | null; projectId?: string }
  | { action: "remove"; id: AgentDriverId }
  | ({ action: "connect"; key?: string } & Endpoint);

async function request<T>(signal: AbortSignal, input?: ModelAction): Promise<T> {
  if (!secureDashboardOrigin(window.location.origin)) {
    throw new ApiError("Use HTTPS or a loopback dashboard to manage AI.", 403, "insecure_origin");
  }
  const body = input && JSON.stringify(input);
  if (body && containsSwitchyardCredential(body)) {
    throw new ApiError("Keep Switchyard credentials out of AI settings.", 400, "credential");
  }
  const response = await apiFetch("/api/ai/connections", {
    signal, redirect: "error", mode: "same-origin", cache: "no-store",
    ...(body && { method: "POST", headers: { "Content-Type": "application/json" }, body }),
  });
  const result = await response.json();
  signal.throwIfAborted();
  return result;
}

// Do not display raw provider diagnostics, error pages or echoed form inputs.
export function modelError(cause: unknown, action?: ModelAction["action"]) {
  if (cause instanceof ApiError) {
    if (cause.code === "insecure_origin") return "Open Switchyard over HTTPS or a loopback tunnel to manage AI.";
    if (cause.code === "credential") return "Keep Switchyard credentials out of AI settings.";
    if (cause.status === 401) return "Your session expired. Sign in again to manage models.";
    if (cause.status === 403) return "Check your workspace and owner or admin access before trying again.";
    if (cause.status === 502 && action === "test") return "No valid text reply. Check the loaded model, credentials and network access.";
    if (cause.status === 400) {
      if (cause.message.startsWith("Use HTTPS")) return "Use HTTPS or a private IP without credentials, query or fragment. Keys require HTTPS or loopback.";
      if (cause.message.startsWith("Keep the key")) return "Keep the key out of displayed fields.";
      if (cause.message.startsWith("Remove an unused")) return "Remove an unused connection before adding another.";
      return "Check the display name, model ID and address. Model IDs and keys cannot contain spaces.";
    }
    if (cause.status === 409) return cause.message.startsWith("That name and model")
      ? "That name and model are already saved. Choose another name."
      : "This model or its settings are unavailable. Refresh the list and check access.";
  }
  if (action === "test") return "Could not confirm a reply. The provider may have processed the test.";
  if (action === "discover") return "Could not finish discovery. Check the dashboard server and try again.";
  return "Could not confirm model settings. Refresh to check before trying again.";
}

function snapshot({ models, projects, defaultId }: ConnectionsView): ConnectionsView {
  if (!Array.isArray(projects) || !Array.isArray(models) || models.some(item => !URL.canParse(item.url))) {
    throw new Error("Invalid connections snapshot.");
  }
  return { models, projects, defaultId };
}

export async function readModels(signal: AbortSignal) {
  return snapshot(await request<ConnectionsView>(signal));
}

interface Result {
  view?: ConnectionsView;
  scan?: Scan;
  notice: string;
}

export async function updateModels(signal: AbortSignal, input: ModelAction): Promise<Result> {
  switch (input.action) {
    case "discover": {
      const result = await request<Discovery>(signal, input);
      const { drivers, pool, found } = result;
      if (![drivers, pool, found].every(Array.isArray)) throw new Error("Invalid discovery response.");
      return { view: snapshot(result), scan: { projectId: input.projectId, drivers, pool, found },
        notice: drivers.some(driver => driver.available) || pool.length || found.length
          ? "Discovery complete. Review the available models below." : "No models found. You can still add an endpoint." };
    }
    case "test": {
      const { ok, latencyMs } = await request<{ ok: boolean; latencyMs: number }>(signal, input);
      if (ok !== true || !Number.isFinite(latencyMs)) throw new Error("Unconfirmed reply.");
      return { notice: `Model replied in ${latencyMs} ms. No project data was sent.` };
    }
  }

  const result = await request<Partial<SavedModel> & { ok?: boolean }>(signal, input);
  const view = await readModels(signal);
  // A successful write alone cannot establish which model is now selected.
  if (input.action === "connect" && result.id && view.models.some(model => model.id === result.id)) {
    return { view, notice: "Connection saved. Test it or review it for new chats." };
  }
  if (input.action === "remove" && result.ok && !view.models.some(model => model.id === input.id)) {
    return { view, notice: "Connection removed." };
  }
  if (input.action === "select" && result.ok) {
    const matches = input.projectId
      ? view.projects.some(project => project.projectId === input.projectId && (project.id ?? null) === input.id)
      : view.defaultId === input.id;
    if (matches) return { view, notice: "Model settings saved for new chats." };
  }
  throw new Error("Could not verify changes.");
}
