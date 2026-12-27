import type { AgentDriverId, RegistryDriverId } from "../agent-runtime/types";

export type Protocol = "ollama" | "compatible" | "messages";
export interface Endpoint {
  kind: Protocol;
  url: string;
  name: string;
  model: string;
}
export type SavedModel = Endpoint & { id: `ai-${string}`; hasKey: boolean };
export type PoolModel = { id: `pool-${string}`; model: string };
export interface ConnectionsView {
  models: SavedModel[];
  defaultId?: AgentDriverId;
  projects: { projectId: string; name: string; id?: AgentDriverId; poolModel?: string }[];
}
export interface Discovery extends ConnectionsView {
  found: Endpoint[];
  drivers: { id: RegistryDriverId; name: string; available: boolean; subscription: boolean }[];
  pool: PoolModel[];
}
