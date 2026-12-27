import type { AiNode } from "../ai-node";
import { isPrivateIpv4 } from "../auto-domains";
import type { AiConnection } from "./connection";

export type ConnectionMode = "cloud" | "local";
export type ConnectionPreset = AiConnection & {
  id: string;
  label: string;
  hint: string;
  models?: string[];
};

export const cloudProviders: ConnectionPreset[] = [
  {
    id: "openai", label: "OpenAI / ChatGPT", name: "OpenAI", providerType: "openai-compatible",
    endpointUrl: "https://api.openai.com/v1", defaultModel: "gpt-5.4-mini",
    models: ["gpt-5.4", "gpt-5.4-nano", "gpt-4o-mini"],
    hint: "Paste your OpenAI API key from platform.openai.com/api-keys, pick a default model, and click Connect.",
  },
  {
    id: "anthropic", label: "Anthropic", name: "Anthropic", providerType: "anthropic-compatible",
    endpointUrl: "https://api.anthropic.com", defaultModel: "claude-sonnet-4-6",
    models: ["claude-haiku-4-5", "claude-opus-4-6"],
    hint: "Create an API key in the Claude Console, paste it here, and choose a Claude model for your account.",
  },
  {
    // Switchyard appends /v1 to discovery and service URLs. Google's native
    // /v1beta/openai base doesn't follow that convention. Never assume a proxy.
    id: "gemini", label: "Gemini", name: "Gemini", providerType: "openai-compatible",
    endpointUrl: "", defaultModel: "gemini-3.1-flash-lite", models: ["gemini-3.5-flash", "gemini-3.5-flash-lite"],
    hint: "In Advanced options, enter your trusted Gemini gateway’s OpenAI-compatible /v1 address. Use the gateway’s key and Gemini model ID.",
  },
  {
    id: "tee", label: "Verified TEE Confidential Cloud — Tinfoil / Maple / PPQ.AI", name: "Confidential Cloud",
    providerType: "openai-compatible", endpointUrl: "", defaultModel: "",
    hint: "Verify the enclave attestation with your provider. Switchyard cannot verify it. Set the HTTPS address in Advanced options, then enter the provider’s key and model ID.",
  },
  {
    id: "custom", label: "Custom OpenAI-compatible", name: "Cloud model", providerType: "openai-compatible",
    endpointUrl: "", defaultModel: "",
    hint: "Enter your provider’s HTTPS base address in Advanced options, then add its model ID and an API key if needed.",
  },
];

export const localRuntimes: ConnectionPreset[] = [
  {
    id: "ollama", label: "Mac mini / Local Ollama", name: "Local Ollama", providerType: "ollama",
    endpointUrl: "http://host.docker.internal:11434", defaultModel: "llama3.3:70b",
    hint: "Start Ollama on your Mac or host. We filled in the local address. Check that your services can reach it and choose a model you’ve downloaded.",
  },
  {
    id: "lm-studio", label: "LM Studio", name: "LM Studio", providerType: "openai-compatible",
    endpointUrl: "http://host.docker.internal:1234/v1", defaultModel: "qwen2.5-coder-32b",
    hint: "Start the local server in LM Studio, then enter the ID of a model you’ve loaded.",
  },
  {
    id: "vllm", label: "Local Docker / vLLM · GPU", name: "Local vLLM", providerType: "vllm",
    endpointUrl: "http://host.docker.internal:8000/v1", defaultModel: "Qwen/Qwen2.5-Coder-32B-Instruct",
    hint: "Start vLLM on your GPU. Use the published port or a service name on a shared Docker network.",
  },
  {
    id: "mlx", label: "MLX / Local Voice", name: "Local MLX", providerType: "openai-compatible",
    endpointUrl: "http://host.docker.internal:8080/v1", defaultModel: "mlx-community/Qwen3-4B-4bit",
    hint: "Start your MLX chat server on your Mac and enter its loaded model ID. Set up voice tools like Caramel-2 separately.",
  },
  {
    id: "tailscale", label: "Tailscale Peer", name: "Tailscale Ollama", providerType: "ollama",
    endpointUrl: "http://mac-mini.tailnet.ts.net:11434", defaultModel: "llama3.3:70b",
    hint: "Enter your peer’s MagicDNS name or 100.x.x.x address. Check tailnet access from both hosts.",
  },
];

// Older nodes store the protocol, not a setup mode. This is only a display
// hint for Edit. Never rewrite a saved address or infer trust from the mode.
export function connectionMode(node: AiNode): ConnectionMode {
  if (node.plan) return node.plan.tier === "local" ? "local" : "cloud";
  if (node.providerType === "ollama" || node.providerType === "vllm") return "local";
  const host = new URL(node.endpointUrl).hostname.replace(/\.$/, "");
  if (host.startsWith("[")) return host === "[::1]" || /^\[f[cd]/.test(host) ? "local" : "cloud";
  if (/^[\d.]+$/.test(host)) return isPrivateIpv4(host) ? "local" : "cloud";
  return !host.includes(".") || /\.(internal|local|localhost|ts\.net)$/.test(host) ? "local" : "cloud";
}
