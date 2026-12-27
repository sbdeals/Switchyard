import { containsSwitchyardCredential } from "./credential-pattern";

// Shared by the dashboard and detached workers. A probe only needs evidence
// of text generation. Never pass even part of its output back to the caller.
export type CompletionPurpose = "answer" | "probe";
// Only direct HTTP calls use the larger tool budget. Detached workers keep
// their existing answer/probe transport and provider-native limits.
export type DirectCompletionPurpose = CompletionPurpose | "tools";
export const TOOL_TOKENS = 8192;
export const TOOL_TIMEOUT_MS = 180_000;
export class IncompleteCompletion extends Error {}
export const PROBE_TOKENS = 64;
export const AI_PROBE_HEADER = "X-Switchyard-AI-Probe";

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Providers may attach errors, refusals or calls to the response, a choice,
// or the message itself. Walk the bounded JSON iteratively, including metadata.
function textOnly(response: unknown) {
  const pending = [response];
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== "object") continue;
    if (record(value)) {
      if (value.error != null || value.refusal != null || value.function_call != null ||
          value.tool_call != null || value.tool_use != null) return false;
      if (value.type === "tool_use" || value.type === "tool_call" || value.type === "function_call" ||
          value.type === "refusal") return false;
      if (value.tool_calls != null && (!Array.isArray(value.tool_calls) || value.tool_calls.length)) return false;
    }
    for (const child of Object.values(value)) {
      if (child && typeof child === "object") pending.push(child);
    }
  }
  return true;
}

export function validInferenceText(value: string) {
  return value.length <= 64_000 && /[^\s\p{Cf}]/u.test(value) && !/[\p{Cc}\p{Cs}]/u.test(value.replace(/[\r\n\t]/g, "")) &&
    !containsSwitchyardCredential(value);
}

/** Accept exactly one assistant message. Older Ollama servers on direct
 * connections can omit done_reason. Detached workers require it explicitly. */
export function completionText(response: unknown, protocol: "openai" | "ollama" | "messages",
  purpose: DirectCompletionPurpose, source: "direct" | "worker"): string {
  const invalid = () => new Error("Invalid completion.");
  if (!record(response) || !textOnly(response)) throw invalid();
  const probe = purpose === "probe";
  let text: unknown;
  if (protocol === "messages") {
    if (response.role !== undefined && response.role !== "assistant") throw invalid();
    if (purpose === "tools" && response.stop_reason === "max_tokens") throw new IncompleteCompletion();
    if (response.stop_reason !== "end_turn" && !(probe && response.stop_reason === "max_tokens")) throw invalid();
    const blocks = response.content;
    if (!Array.isArray(blocks) || blocks.length !== 1 || !record(blocks[0]) || blocks[0].type !== "text") throw invalid();
    text = blocks[0].text;
  } else {
    let message: unknown;
    if (protocol === "ollama") {
      const reason = response.done_reason;
      if (purpose === "tools" && (reason === "length" || response.done === false)) throw new IncompleteCompletion();
      if (response.done !== true || !(reason === "stop" || (probe && reason === "length") ||
          (source === "direct" && reason === undefined))) throw invalid();
      message = response.message;
    } else {
      const choices = response.choices;
      if (!Array.isArray(choices) || choices.length !== 1 || !record(choices[0])) throw invalid();
      const { finish_reason: reason } = choices[0];
      if (purpose === "tools" && (reason === "length" || reason == null)) throw new IncompleteCompletion();
      if (reason !== "stop" && !(probe && reason === "length")) throw invalid();
      message = choices[0].message;
    }
    if (!record(message) || (message.role !== undefined && message.role !== "assistant")) throw invalid();
    text = message.content;
  }
  if (purpose === "tools" && typeof text === "string" && text.length > 64_000) throw new IncompleteCompletion();
  if (typeof text !== "string" || !validInferenceText(text)) throw invalid();
  // Reserve space in worker polls for health, model names and report metadata.
  if (source === "worker" && Buffer.byteLength(JSON.stringify(text)) > 90 * 1024) throw invalid();
  return probe ? "OK" : text;
}
