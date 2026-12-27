import "server-only";
import { completionText, PROBE_TOKENS, type CompletionPurpose } from "../ai-completion";
import { normalizeAiEndpoint, openAiBaseUrl } from "@/lib/ai-endpoint";
import { readAiBody, requestAi } from "@/lib/ai-http";
import type { AiNode } from "@/lib/ai-node";

/** One bounded completion. Never execute tool calls, return diagnostics or retry elsewhere. */
export async function chatWithNode(
  node: Pick<AiNode, "providerType" | "endpointUrl" | "defaultModel">,
  key: string | undefined, instructions: string, prompt: string, purpose: CompletionPurpose | "draft" = "answer", signal?: AbortSignal,
): Promise<string> {
  const ollama = node.providerType === "ollama";
  const anthropic = node.providerType === "anthropic-compatible";
  const draft = purpose === "draft";
  const tokens = purpose === "probe" ? PROBE_TOKENS : draft || anthropic ? 2048 : 1024;
  const url = ollama ? normalizeAiEndpoint(node.endpointUrl) + "/api/chat"
    : openAiBaseUrl(node.endpointUrl) + (anthropic ? "/messages" : "/chat/completions");
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (anthropic) {
    headers["anthropic-version"] = "2023-06-01";
    if (key) headers["x-api-key"] = key;
  } else if (key) headers.Authorization = "Bearer " + key;

  const messages = [{ role: "user", content: prompt }];
  if (!anthropic) messages.unshift({ role: "system", content: instructions });
  const deadline = AbortSignal.timeout(45_000);
  const response = await requestAi(new URL(url), {
    method: "POST", headers, signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    body: JSON.stringify({
      model: node.defaultModel, messages, stream: false,
      ...(anthropic ? { system: instructions, max_tokens: tokens }
        : ollama ? { ...(draft && { format: "json" }), options: { num_predict: tokens } }
          : draft ? { max_completion_tokens: tokens } : { max_tokens: tokens }),
    }),
  });
  try {
    if (response.statusCode !== 200) throw new Error();
    const result = JSON.parse(await readAiBody(response, 128 * 1024));
    return completionText(result, anthropic ? "messages" : ollama ? "ollama" : "openai", draft ? "answer" : purpose, "direct");
  } finally {
    response.destroy();
  }
}
