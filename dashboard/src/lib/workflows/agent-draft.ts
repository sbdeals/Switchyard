import "server-only";
import { invokeCli } from "@/lib/agent-runtime/driver-cli";
import { runModel } from "@/lib/agent-runtime/driver-http";
import type { RegistryDriverId } from "@/lib/agent-runtime/types";
import { chatWithNode } from "@/lib/ai-nodes/chat";
import type { AiNode } from "@/lib/ai-node";
import { contextRedactor } from "@/lib/context-graph/redact";
import { redactErrorMessage } from "@/lib/error-redaction";
import { json } from "@/lib/platform/api";
import { workflowAgentPrompt } from "./agent-prompt";
import { validateWorkflow } from "./model";
import type { Step } from "./types";

type Connection = { driver: RegistryDriverId; actor: string } | { node: Pick<AiNode, "defaultModel" | "providerType" | "endpointUrl">; key?: string };

async function ask(connection: Connection, prompt: string): Promise<string> {
  if ("driver" in connection) {
    const { driver, actor } = connection;
    return driver === "local-ollama" || driver === "openai-compatible"
      ? runModel(driver, workflowAgentPrompt, prompt)
      : invokeCli(driver, actor, workflowAgentPrompt + "\n" + prompt);
  }

  return chatWithNode(connection.node, connection.key, workflowAgentPrompt, prompt, "draft");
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
