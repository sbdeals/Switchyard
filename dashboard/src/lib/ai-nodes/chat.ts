import "server-only";
import { normalizeAiEndpoint, openAiBaseUrl } from "@/lib/ai-endpoint";
import { readAiBody, requestAi } from "@/lib/ai-http";
import type { AiNode } from "@/lib/ai-node";

/** One bounded completion. Never execute tool calls, return diagnostics or retry elsewhere. */
export async function chatWithNode(
  node: Pick<AiNode, "providerType" | "endpointUrl" | "defaultModel">,
  key: string | undefined, instructions: string, prompt: string, draft = false, signal?: AbortSignal,
): Promise<string> {
  const ollama = node.providerType === "ollama";
  const anthropic = node.providerType === "anthropic-compatible";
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
      ...(anthropic ? { system: instructions, max_tokens: 2048 }
        : ollama ? { ...(draft && { format: "json" }), options: { num_predict: draft ? 2048 : 1024 } }
          : draft ? { max_completion_tokens: 2048 } : { max_tokens: 1024 }),
    }),
  });
  try {
    if (response.statusCode !== 200) throw new Error();
    const result = JSON.parse(await readAiBody(response, 128 * 1024));
    if (result.error) throw new Error();
    if (anthropic) {
      if (result.stop_reason !== "end_turn" || !Array.isArray(result.content) || result.content.length !== 1 ||
          result.content[0].type !== "text" || typeof result.content[0].text !== "string") throw new Error();
      return result.content[0].text;
    }
    const choice = Array.isArray(result.choices) ? result.choices[0] : undefined;
    const message = ollama ? result.message : choice?.message;
    const done = ollama ? result.done === true && (!result.done_reason || result.done_reason === "stop")
      : choice?.finish_reason === "stop";
    if (!done || message.function_call || (message.tool_calls != null &&
      (!Array.isArray(message.tool_calls) || message.tool_calls.length))) throw new Error();
    if (typeof message.content !== "string") throw new Error();
    return message.content;
  } finally {
    response.destroy();
  }
}
