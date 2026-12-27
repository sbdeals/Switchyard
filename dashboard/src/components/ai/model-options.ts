import { builtinDriver, isRegistryDriver, type AgentDriverId, type RegistryDriverId } from "@/lib/agent-runtime/types";
import type { ConnectionsView, Discovery, PoolModel, SavedModel } from "@/lib/ai-connections/types";

export type Project = ConnectionsView["projects"][number];
export type Scan = Pick<Discovery, "drivers" | "pool" | "found"> & { projectId?: string };

export interface ModelOption {
  id: AgentDriverId;
  name: string;
  detail: string;
  source: "builtin" | "endpoint" | "device" | "subscription" | "server";
  saved?: SavedModel;
  unavailable?: string;
}

// The read-only snapshot names the configured driver by ID. It does not
// expose the operator's environment or establish that a provider is online.
const registry: Record<RegistryDriverId, string> = {
  "codex-cli": "Codex CLI", "claude-code": "Claude Code", "gemini-cli": "Gemini CLI",
  "local-ollama": "Local Ollama", "openai-compatible": "OpenAI-Compatible",
};

const builtin: ModelOption = {
  id: "builtin", name: builtinDriver.name, source: "builtin",
  detail: "Checks apps on the dashboard. No model receives your questions.",
};

function endpoint(saved: SavedModel): ModelOption {
  const { host, hostname } = new URL(saved.url);
  const location = ["localhost", "127.0.0.1", "[::1]"].includes(hostname) ? "Dashboard host"
    : hostname === "host.docker.internal" ? "Docker host" : "Network endpoint";
  return { id: saved.id, name: saved.name, detail: saved.model + " on " + host + " · " + location, source: "endpoint", saved };
}

function driver(id: RegistryDriverId, scan?: Scan): ModelOption {
  const found = scan?.drivers.find(item => item.id === id);
  const subscription = id !== "local-ollama" && id !== "openai-compatible";
  return {
    id, name: registry[id], source: subscription ? "subscription" : "server",
    detail: subscription ? "Subscription account on the dashboard server" : "Endpoint configured on the dashboard server",
    unavailable: scan && !found?.available ? "Unavailable for this account at last check" : undefined,
  };
}

function device({ id, model }: PoolModel): ModelOption {
  return { id, name: model, source: "device", detail: "Approved computer in this project’s shared pool" };
}

export function effectiveModel(view: ConnectionsView, project?: Project, scan?: Scan): ModelOption {
  const id = project?.id ?? view.defaultId ?? "builtin";
  if (id === "builtin") return builtin;
  if (isRegistryDriver(id)) return driver(id, scan);
  const saved = view.models.find(item => item.id === id);
  if (saved) return endpoint(saved);
  if (project?.poolModel && id.startsWith("pool-")) {
    const available = scan?.projectId !== project.projectId || scan.pool.some(item => item.id === id);
    return { ...device({ id: id as PoolModel["id"], model: project.poolModel }),
      unavailable: available ? undefined : "No approved computer offered this model at last check" };
  }
  return { id, source: "endpoint", name: "Missing connection", detail: "Built-in checks are available.",
    unavailable: "Choose another model" };
}

export function modelOptions(view: ConnectionsView, project?: Project, scan?: Scan) {
  const current = effectiveModel(view, project, scan);
  const saved = view.models.map(endpoint);
  const devices = project && scan?.projectId === project.projectId ? scan.pool.map(device) : [];
  const drivers = scan?.drivers.filter(item => item.available).map(item => driver(item.id, scan)) ?? [];
  if (current.source === "device" && !devices.some(item => item.id === current.id)) devices.push(current);
  if (isRegistryDriver(current.id) && !drivers.some(item => item.id === current.id)) drivers.push(current);
  const found = scan?.found.filter(item => !view.models.some(saved => saved.url === item.url &&
    saved.kind === item.kind && saved.model === item.model)) ?? [];
  return { current, saved, devices, drivers, found, builtin };
}
