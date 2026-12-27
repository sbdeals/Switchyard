import type { AiPlan } from "./ai-nodes/catalog";
import { containsSwitchyardCredential } from "./credential-pattern";

// Shared API types. Only the write payload ever contains a plaintext key.
export const aiProviderLabels = {
  ollama: "Ollama",
  "openai-compatible": "OpenAI-compatible",
  vllm: "vLLM",
  "anthropic-compatible": "Anthropic-compatible",
  custom: "Custom",
} as const;

export type AiProviderType = keyof typeof aiProviderLabels;

export interface AiProbe {
  status: "online" | "degraded" | "offline";
  reachable: boolean;
  latencyMs: number;
  models: string[];
  checkedAt: string;
  error?: string;
  hint?: string;
}

export interface AiScope {
  projectId: string;
  environmentId: string;
}

export interface AiNode extends AiScope {
  id: string;
  name: string;
  providerType: AiProviderType;
  endpointUrl: string;
  defaultModel: string;
  fallbackModel?: string;
  /** Optional user intent. Never treated as attestation or runtime settings. */
  plan?: AiPlan;
  hasApiKey: boolean;
  position?: { x: number; y: number };
  connectedServiceIds: string[];
  lastProbe?: AiProbe;
}

export interface AiWirePreview {
  variables: { key: string; value: string; action: "add" | "update" | "unchanged"; secret: boolean }[];
  revision: string;
}

export function aiNodesUrl(scope: AiScope, id?: string, action?: "probe" | "wire") {
  const query = new URLSearchParams({ projectId: scope.projectId, environmentId: scope.environmentId });
  return `/api/ai-nodes${id ? "/" + encodeURIComponent(id) : ""}${action ? "/" + action : ""}?${query}`;
}

// Values are written literally to dotenv and may come from provider discovery.
export function isAiModel(value: unknown): value is string {
  return typeof value === "string" && /^[\w.@:+/-]{1,256}$/.test(value) && !containsSwitchyardCredential(value);
}
