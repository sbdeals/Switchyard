import "server-only";
import { isIP } from "node:net";
import { completionText, IncompleteCompletion, PROBE_TOKENS, TOOL_TIMEOUT_MS, TOOL_TOKENS, type DirectCompletionPurpose } from "../ai-completion";
import type { AgentDriverId } from "./types";

type EndpointId = Extract<AgentDriverId, "local-ollama" | "openai-compatible">;

/** Operator configuration only. Use literal addresses all the way to the socket
 * so no DNS response or redirect can change the destination after validation. */
export function validateDriverEndpoint(value: string): URL {
  const invalid = new Error("Expected a local or tailnet model endpoint.");
  if (value.length > 128) throw invalid;
  const host = /^https?:\/\/(localhost|[\d.]+|\[[\da-f:]+\])(?::[1-9]\d{0,4})?(?:\/v1)?\/?$/i.exec(value)?.[1];
  if (!host || !URL.canParse(value)) throw invalid;
  const url = new URL(value);
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  else if (isIP(host) === 4) {
    const [a, b, c] = host.split(".").map(Number);
    // Alibaba's metadata service is inside the CGNAT range used by Tailscale.
    const tailnet = a === 100 && b >= 64 && b <= 127 && !(b === 100 && c === 100);
    if (!(tailnet || host === "127.0.0.1" || a === 10 || (a === 192 && b === 168)
      || (a === 172 && b >= 16 && b <= 31))) throw invalid;
  } else {
    // Only canonical IPv6 loopback and tailnet destinations. Reject mapped
    // IPv4 and transition addresses regardless of their input spelling.
    const literal = url.hostname.slice(1, -1);
    if (isIP(literal) !== 6 || (literal !== "::1" && !literal.startsWith("fd7a:115c:a1e0:"))) throw invalid;
  }
  return url;
}

function config(id: EndpointId) {
  const ollama = id === "local-ollama";
  const base = ollama ? process.env.SWITCHYARD_OLLAMA_URL : process.env.SWITCHYARD_OPENAI_BASE_URL;
  const model = ollama ? process.env.SWITCHYARD_OLLAMA_MODEL : process.env.SWITCHYARD_OPENAI_MODEL;
  if (!base || !model?.trim()) throw new Error("Model unavailable.");
  return { ollama, url: validateDriverEndpoint(base), model };
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** The last frame can invalidate the whole reply. Keep every frame for
 * completionText's nested error/tool checks and emit only numeric progress.
 * Redaction also needs the entire answer, including split credential lines. */
function ollamaFrames(onProgress: (characters: number) => void) {
  const frames: Record<string, unknown>[] = [];
  let content = "";
  let characters = 0;
  let terminal: Record<string, unknown> | undefined;
  return {
    accept(line: string) {
      if (!line.trim()) return;
      const frame: unknown = JSON.parse(line);
      if (terminal || !record(frame) || typeof frame.done !== "boolean" || (!frame.done && frame.done_reason != null)
        || !record(frame.message) || (frame.message.role !== undefined && frame.message.role !== "assistant")
        || typeof frame.message.content !== "string") throw new Error("Invalid model stream.");
      frames.push(frame);
      if (frames.length > TOOL_TOKENS * 2) throw new IncompleteCompletion();
      if (frame.done) terminal = frame;
      const part = frame.message.content;
      if (part) {
        content += part;
        if (content.length > 64_000) throw new IncompleteCompletion();
        characters += Array.from(part).length;
        onProgress(characters);
      }
    },
    result() {
      if (!terminal) throw new IncompleteCompletion();
      return { done: true, done_reason: terminal.done_reason, message: { content }, frames };
    },
  };
}

// No ambient cookies, auth forwarding or automatic redirects.
async function request(
  id: EndpointId, caller?: AbortSignal, chat?: { instructions: string; prompt: string; purpose: DirectCompletionPurpose },
  onProgress?: (characters: number) => void,
): Promise<Record<string, unknown>> {
  caller?.throwIfAborted();
  const { ollama, url, model } = config(id);
  const key = !ollama && process.env.SWITCHYARD_OPENAI_API_KEY;
  const discovery = chat === undefined;
  const tools = chat?.purpose === "tools";
  const tokens = chat?.purpose === "probe" ? PROBE_TOKENS : tools ? TOOL_TOKENS : 1024;
  const stream = ollama && (chat?.purpose === "answer" || tools) && onProgress ? ollamaFrames(onProgress) : undefined;
  // Ollama wraps each generated token in a JSON frame. Keep the final text
  // bounded separately so framing overhead doesn't cut off a complete page.
  const maxBytes = tools && stream ? 4 * 1024 * 1024 : 128 * 1024;
  const deadline = AbortSignal.timeout(discovery ? 2000 : tools ? TOOL_TIMEOUT_MS : 45_000);
  const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
  url.pathname = ollama ? (discovery ? "/api/tags" : "/api/chat") : (discovery ? "/v1/models" : "/v1/chat/completions");
  const response = await fetch(url, {
    method: discovery ? "GET" : "POST",
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
    signal,
    headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: discovery ? undefined : JSON.stringify({
      model, messages: [{ role: "system", content: chat.instructions }, { role: "user", content: chat.prompt }], stream: !!stream,
      ...(ollama ? { options: { num_predict: tokens } } : { max_tokens: tokens }),
    }),
  });
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new Error("Model unavailable.");
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  let bytes = 0;
  try {
    signal.throwIfAborted();
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new IncompleteCompletion();
      const chunk = decoder.decode(value, { stream: true });
      pending += chunk;
      if (stream && chunk.includes("\n")) {
        const lines = pending.split("\n");
        pending = lines.pop()!;
        for (const line of lines) {
          stream.accept(line);
          signal.throwIfAborted();
        }
      }
    }
    pending += decoder.decode();
    if (stream) {
      stream.accept(pending);
      return stream.result();
    }
    const result: unknown = JSON.parse(pending);
    if (!record(result) || result.error) throw new Error("Model unavailable.");
    return result;
  } catch (error) {
    cancel();
    if (tools && (deadline.aborted || error instanceof SyntaxError)) throw new IncompleteCompletion();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

export async function probeModel(id: EndpointId, signal?: AbortSignal): Promise<boolean> {
  const { model, ollama } = config(id);
  const result = await request(id, signal);
  const models = ollama ? result.models : result.data;
  return Array.isArray(models) && models.some((entry: unknown) => record(entry) &&
    (ollama ? entry.name === model || entry.name === `${model}:latest` : entry.id === model));
}

export async function runModel(
  id: EndpointId, instructions: string, prompt: string, purpose: DirectCompletionPurpose = "answer",
  signal?: AbortSignal, onProgress?: (characters: number) => void,
): Promise<string> {
  const result = await request(id, signal, { instructions, prompt, purpose }, onProgress);
  signal?.throwIfAborted();
  return completionText(result, id === "local-ollama" ? "ollama" : "openai", purpose, "direct");
}
