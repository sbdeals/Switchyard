import type { AiNode } from "../ai-node";
import { findAiPreset, parseAiPlan, PRIVACY_TIERS, type AiPlan } from "./catalog";

export type AiConnection = Pick<AiNode, "name" | "providerType" | "endpointUrl" | "defaultModel" | "fallbackModel">;

/** Suggestions only. No URL, key or model string is accepted from a handoff. */
export function plannedConnection(input: AiPlan | undefined): AiConnection | undefined {
  const plan = parseAiPlan(input);
  if (!plan) return;
  const preset = findAiPreset(plan.presetId);
  if (!preset?.modelId) return;
  if (plan.tier !== "local") {
    // No provider is assumed to have attestation or a retention agreement.
    return { name: "Cloud model", providerType: "openai-compatible", endpointUrl: "", defaultModel: "" };
  }
  const port = preset.id === "loyal-6gb" ? 8080 : 1234;
  return {
    name: preset.name, providerType: "openai-compatible",
    endpointUrl: "http://host.docker.internal:" + port + "/v1", defaultModel: preset.modelId,
  };
}

export function planBadge(plan: AiPlan | undefined) {
  if (!plan) return;
  if (plan.tier === "local") return findAiPreset(plan.presetId)?.hardware;
  return PRIVACY_TIERS.find(tier => tier.id === plan.tier)?.short + " goal";
}
