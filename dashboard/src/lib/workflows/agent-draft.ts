import "server-only";
import { invokeCli } from "@/lib/agent-runtime/driver-cli";
import { runModel } from "@/lib/agent-runtime/driver-http";
import type { AgentDriverId } from "@/lib/agent-runtime/types";
import { normalizeAiEndpoint, openAiBaseUrl } from "@/lib/ai-endpoint";
import { readAiBody, requestAi } from "@/lib/ai-http";
import type { AiNode } from "@/lib/ai-node";
import { contextRedactor } from "@/lib/context-graph/redact";
import { redactErrorMessage } from "@/lib/error-redaction";
import { json } from "@/lib/platform/api";
import { workflowAgentPrompt } from "./agent-prompt";
import { validateWorkflow } from "./model";
import type { Step } from "./types";

type Connection = { driver: AgentDriverId; actor: string } | { node: AiNode; key?: string };

async function ask(connection: Connection, prompt: string): Promise<string> {
  if ("driver" in connection) {
    const { driver, actor } = connection;
    return driver === "local-ollama" || driver === "openai-compatible"
      ? runModel(driver, workflowAgentPrompt, prompt)
      : invokeCli(driver, actor, workflowAgentPrompt + "\n" + prompt);
  }

  const { node, key } = connection;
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
  if (!anthropic) messages.unshift({ role: "system", content: workflowAgentPrompt });
  const response = await requestAi(new URL(url), {
    method: "POST", headers, signal: AbortSignal.timeout(45_000),
    body: JSON.stringify({
      model: node.defaultModel, messages, stream: false,
      ...(anthropic ? { system: workflowAgentPrompt, max_tokens: 2048 }
        : ollama ? { format: "json", options: { num_predict: 2048 } }
          : { max_completion_tokens: 2048 }),
    }),
  });
  try {
    if (response.statusCode !== 200) throw new Error();
    const result = JSON.parse(await readAiBody(response, 128 * 1024));
    if (result.error) throw new Error();
    if (anthropic) {
      if (result.stop_reason !== "end_turn" || result.content?.length !== 1 ||
          result.content[0].type !== "text") throw new Error();
      return result.content[0].text;
    }
    const choice = result.choices?.[0];
    const message = ollama ? result.message : choice?.message;
    const done = ollama ? result.done === true && (!result.done_reason || result.done_reason === "stop")
      : choice?.finish_reason === "stop";
    if (!done || message.function_call || (message.tool_calls != null &&
      (!Array.isArray(message.tool_calls) || message.tool_calls.length))) throw new Error();
    return message.content;
  } finally {
    response.destroy();
  }
}

// A generated step cannot choose a real destination or opt into sharing.
function prepareForReview(steps: Step[]) {
  for (const step of steps) {
    if (step.type === "http" || step.type === "notification") step.url = "";
    if (step.type === "ai") step.localOnly = true;
    if (step.type === "condition") {
      prepareForReview(step.then);
      prepareForReview(step.else);
    }
  }
}

export function reviewDraft(text: string, secrets: string[], key?: string) {
  try {
    if (typeof text !== "string") throw new Error();
    const workflow = validateWorkflow(JSON.parse(text));
    if (workflow.webhookSecret !== undefined) throw new Error();
    prepareForReview(workflow.steps);
    // Check decoded values after parsing, including nested steps and keys.
    const serialized = JSON.stringify(workflow);
    const fields = serialized.replace(/[{}]/g, " ");
    if (redactErrorMessage(serialized, "", [key, process.env.SWITCHYARD_OPENAI_API_KEY]) !== serialized ||
        contextRedactor(secrets, true)(fields) !== fields) throw new Error();
    return json({ workflow });
  } catch {
    return json({ error: "Use one valid workflow JSON object without credentials or signing keys." }, 400);
  }
}

export async function draftWorkflow(goal: string, connection: Connection, secrets: string[]) {
  const key = "key" in connection ? connection.key : undefined;
  if (key && goal.includes(key)) return json({ error: "Keep credentials out of your goal." }, 400);
  try {
    const text = await ask(connection, JSON.stringify({ goal }));
    return reviewDraft(text, secrets, key);
  } catch {
    // Provider errors and malformed output can contain headers and prompts.
    return json({ error: "The agent could not return a safe draft. Check the connection or rephrase your goal." }, 502);
  }
}
