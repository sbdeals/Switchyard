// Release-brief planning data. No discovery, installation, or remote lookup.
export const PRIVACY_TIERS = [
  {
    id: "local", label: "100% Local / Self-Hosted", short: "Local",
    description: "Nothing leaves your machine.",
    note: "This requires every component on the same device with forwarding, external logs and cloud fallbacks off. A self-hosted server elsewhere still receives your data.",
  },
  {
    id: "tee", label: "Verified Hardware TEE Confidential Cloud", short: "Hardware TEE",
    description: "Encrypted inside verified hardware enclaves.",
    note: "Check Tinfoil, Maple or PPQ.AI on confidentialinference.net and independently verify the enclave attestation for your endpoint. Switchyard cannot attest it.",
  },
  {
    id: "policy", label: "Policy Zero-Retention Cloud", short: "Policy cloud",
    description: "Provider promises not to store data (legal policy only, not hardware-enforced).",
    note: "Check the exact model, account terms, logs and retention exceptions before sending data.",
  },
] as const;

export type PrivacyTier = (typeof PRIVACY_TIERS)[number]["id"];
export function isPrivacyTier(value: unknown): value is PrivacyTier {
  return PRIVACY_TIERS.some(tier => value === tier.id);
}

export const PRESET_KINDS = {
  model: "Local chat models", quantized: "Smaller model files", cache: "Memory savings",
  tuning: "Fine-tuning", routing: "Model routing", voice: "Local voice", agent: "Computer control",
};

export type AiPreset = {
  readonly id: string;
  readonly name: string;
  readonly kind: keyof typeof PRESET_KINDS;
  readonly hardware: string;
  readonly minRamGB?: number;
  readonly platform?: "mac" | "gpu-or-mac";
  readonly summary: string;
  readonly requirements: string;
  // An editable alias for a loaded chat model, never a download identifier.
  readonly modelId?: string;
};

export const AI_CATALOG: readonly AiPreset[] = [
  {
    id: "inkling-2-mini", kind: "model", name: "Inkling 2 Mini", modelId: "inkling-2-mini",
    hardware: "24GB GPU / Mac", minRamGB: 24, platform: "gpu-or-mac",
    summary: "Thinking Machines Lab · Apache 2.0 · 26.4B MoE with 3.4B active. About 20GB for the model.",
    requirements: "Leave room for the operating system and longer conversations. Load a compatible build on your model server.",
  },
  {
    id: "qwen4-35b-a3b", kind: "model", name: "Qwen4-35B-A3B", modelId: "Qwen4-35B-A3B",
    hardware: "32GB Mac", minRamGB: 32, platform: "mac",
    summary: "Apache 2.0 · A larger local chat option for Macs with unified memory.",
    requirements: "Check the model format and context length against available memory before loading.",
  },
  {
    id: "muse-glimmer", kind: "model", name: "Meta Muse Glimmer 1.5", modelId: "muse-glimmer-1.5",
    hardware: "24GB Mac", minRamGB: 24, platform: "mac",
    summary: "Local model for a Mac with unified memory.",
    requirements: "Check the release terms and confirm support in your model server.",
  },
  {
    id: "nemotron-lightning", kind: "model", name: "NVIDIA Nemotron 3.5 Lightning", modelId: "nemotron-3.5-lightning",
    hardware: "Check GPU memory",
    summary: "Run locally or pair with NeMo Switchyard for local and cloud model routing.",
    requirements: "Check your exact build’s memory needs. Disable remote routes for a local-only setup.",
  },
  {
    id: "loyal-6gb", kind: "quantized", name: "Loyal 6GB", modelId: "loyal-6gb",
    hardware: "8GB Laptop", minRamGB: 8,
    summary: "Qwen3.8-27B · Ternary weights (-1, 0, +1) in a 6.16GB GGUF file.",
    requirements: "Requires a patched llama.cpp runtime. The file size excludes working memory and the context cache. Start with a short context.",
  },
  {
    id: "deepseek-flash", kind: "quantized", name: "Unsloth 1-bit DeepSeek V4.1-Flash", modelId: "deepseek-v4.1-flash-1bit",
    hardware: "64GB–128GB RAM", minRamGB: 64,
    summary: "A 1-bit build for a high-memory desktop.",
    requirements: "Check the quantization format with your runtime and budget extra memory for context.",
  },
  {
    id: "turboquant", kind: "cache", name: "Google TurboQuant", hardware: "Compatible runtime",
    summary: "Targets up to 6× KV-cache compression for longer conversations. Model weights are unchanged.",
    requirements: "Enable it on a supported server and compare memory, quality and latency with the same prompt.",
  },
  {
    id: "inkling-lora", kind: "tuning", name: "Unsloth · Inkling-2-Mini LoRA", hardware: "Training GPU",
    summary: "Human-writing preset for adapting tone and phrasing with a small set of trainable weights.",
    requirements: "Use approved writing samples. Check adapter support in Unsloth, train locally and load the adapter with its matching base model.",
  },
  {
    id: "nemo-switchyard", kind: "routing", name: "NVIDIA NeMo Switchyard", hardware: "Local / cloud",
    summary: "Choose between a local model such as Nemotron 3.5 Lightning and a hosted model by task.",
    requirements: "Configure routes in NeMo. Keep private data local and disable cloud fallback for local-only requests.",
  },
  {
    id: "caramel-2", kind: "voice", name: "Caramel-2", hardware: "Apple Silicon", platform: "mac",
    summary: "1.1B · Apache 2.0 · MLX text-to-speech with natural laughs, hesitations and pauses. About 0.2s to first audio.",
    requirements: "Use MLX on Apple Silicon. Measure latency on your own hardware before live calls.",
  },
  {
    id: "ego-persona", kind: "voice", name: "Ego Persona-Voice + open-cascade",
    hardware: "24GB GPU / 48GB+ Mac", minRamGB: 24, platform: "gpu-or-mac",
    summary: "Apache 2.0 · A local spoken-voice wrapper for an OpenAI-compatible language model.",
    requirements: "Avoid Ego’s hosted try page. Run open-cascade, audio processing and the model locally to keep speech on-device.",
  },
  {
    id: "muse-duplex", kind: "voice", name: "Muse Duplex", hardware: "Check model size",
    summary: "Open weights for real-time voice and screen understanding.",
    requirements: "Confirm local runtime support. Share only the intended window and grant microphone access for the session.",
  },
  {
    id: "noca", kind: "agent", name: "NVIDIA NOCA", hardware: "Docker + OpenShell",
    summary: "Apache 2.0 · Sandboxed multi-machine computer use with a Docker harness and automatic model profiles for Qwen, DeepSeek, Kimi, GLM, Gemma, Nemotron and Inkling.",
    requirements: "Use an isolated OpenShell sandbox. Limit permissions and approve each machine and network destination.",
  },
  {
    id: "freefall", kind: "agent", name: "Freefall", hardware: "Local model server",
    summary: "MIT · Streaming voice and screen control with Ollama, LM Studio or vLLM and local Whisper.",
    requirements: "Run speech recognition and inference locally. Limit screen capture and require review before actions.",
  },
  {
    id: "skyfall", kind: "agent", name: "Skyfall", hardware: "Apple Silicon", platform: "mac",
    summary: "Uses the Apple Neural Engine on Mac. About 82ms latency on supported hardware.",
    requirements: "Measure on your Mac and limit accessibility and screen recording permissions.",
  },
  {
    id: "opensky", kind: "agent", name: "Opensky", hardware: "Qwen3-VL 2B",
    summary: "MIT · Computer control with signed installers and a small local vision model.",
    requirements: "Verify the installer signature and restrict Qwen3-VL 2B to the windows it needs.",
  },
  {
    id: "deskdive", kind: "agent", name: "DeskDive", hardware: "MCP host",
    summary: "Rust desktop control through the Model Context Protocol (MCP).",
    requirements: "Keep the MCP connection local. Allow only required actions and review sensitive changes.",
  },
];

export function findAiPreset(id: string) {
  return AI_CATALOG.find(preset => preset.id === id);
}

export const HARDWARE_OPTIONS = [
  { label: "8GB Laptop", gb: 8, platform: "ram" },
  { label: "24GB GPU", gb: 24, platform: "gpu" },
  { label: "24GB Mac", gb: 24, platform: "mac" },
  { label: "32GB Mac", gb: 32, platform: "mac" },
  { label: "48GB+ Mac", gb: 48, platform: "mac" },
  { label: "64GB+ Mac", gb: 64, platform: "mac" },
  { label: "64GB–128GB RAM", gb: 64, platform: "ram" },
] as const;

/** Recommendations are limited to the hardware profiles in the release brief. */
export function recommendedModels(label: string) {
  const hardware = HARDWARE_OPTIONS.find(option => option.label === label);
  return AI_CATALOG.filter(preset => {
    if (!preset.modelId) return false;
    if (!hardware) return true;
    if (!preset.minRamGB || preset.minRamGB > hardware.gb) return false;
    if (preset.platform === "mac") return hardware.platform === "mac";
    if (preset.platform === "gpu-or-mac") return hardware.platform !== "ram";
    return hardware.platform !== "gpu";
  });
}

export interface AiPlan {
  presetId: string;
  tier: PrivacyTier;
  turboQuant: boolean;
}
export const DEFAULT_AI_PLAN: AiPlan = { presetId: "inkling-2-mini", tier: "local", turboQuant: false };

export function parseAiPlan(value: unknown): AiPlan | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== 3 || !Object.hasOwn(value, "presetId") ||
      !Object.hasOwn(value, "tier") || !Object.hasOwn(value, "turboQuant")) return;
  const { presetId, tier, turboQuant } = value as Record<string, unknown>;
  if (typeof presetId !== "string" || !isPrivacyTier(tier) || typeof turboQuant !== "boolean") return;
  const preset = findAiPreset(presetId);
  if (!preset || (turboQuant && (tier !== "local" || !preset.modelId))) return;
  return { presetId, tier, turboQuant };
}

// Cross-page handoff accepts only known slugs, a privacy goal and a cache flag.
export function encodeAiPlan(value: AiPlan): string {
  const plan = parseAiPlan(value);
  return plan ? [plan.tier, plan.presetId, plan.turboQuant ? "1" : "0"].join(".") : "";
}

export function decodeAiPlan(value: string | null): AiPlan | undefined {
  if (!value || value.length > 80) return;
  const [tier, presetId, flag, extra] = value.split(".");
  if (extra !== undefined || (flag !== "0" && flag !== "1")) return;
  return parseAiPlan({ presetId, tier, turboQuant: flag === "1" });
}
