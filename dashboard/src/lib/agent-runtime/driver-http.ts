import "server-only";
import { isIP } from "node:net";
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

// No streaming protocol, ambient cookies, auth forwarding or automatic redirects.
async function request(id: EndpointId, chat?: { instructions: string; prompt: string }): Promise<Record<string, unknown>> {
  const { ollama, url, model } = config(id);
  const key = !ollama && process.env.SWITCHYARD_OPENAI_API_KEY;
  const probe = chat === undefined;
  url.pathname = ollama ? (probe ? "/api/tags" : "/api/chat") : (probe ? "/v1/models" : "/v1/chat/completions");
  const response = await fetch(url, {
    method: probe ? "GET" : "POST",
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
    signal: AbortSignal.timeout(probe ? 2000 : 45_000),
    headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: probe ? undefined : JSON.stringify({
      model, messages: [{ role: "system", content: chat.instructions }, { role: "user", content: chat.prompt }], stream: false,
      ...(ollama ? { options: { num_predict: 1024 } } : { max_tokens: 1024 }),
    }),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("Model unavailable.");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > 128 * 1024) {
      await reader.cancel();
      throw new Error("Model output too large.");
    }
    chunks.push(value);
  }
  const result: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!record(result) || result.error) throw new Error("Model unavailable.");
  return result;
}

export async function probeModel(id: EndpointId): Promise<boolean> {
  const { model, ollama } = config(id);
  const result = await request(id);
  const models = ollama ? result.models : result.data;
  return Array.isArray(models) && models.some((entry: unknown) => record(entry) &&
    (ollama ? entry.name === model || entry.name === `${model}:latest` : entry.id === model));
}

export async function runModel(id: EndpointId, instructions: string, prompt: string): Promise<string> {
  const result = await request(id, { instructions, prompt });
  const choice: unknown = Array.isArray(result.choices) ? result.choices[0] : undefined;
  const ollama = id === "local-ollama";
  const message = ollama ? result.message : record(choice) && choice.message;
  const done = ollama ? result.done === true && (!result.done_reason || result.done_reason === "stop")
    : record(choice) && choice.finish_reason === "stop";
  if (!done || !record(message) || message.function_call || typeof message.content !== "string"
    || (message.tool_calls != null && (!Array.isArray(message.tool_calls) || message.tool_calls.length > 0))) {
    throw new Error("Incomplete model response.");
  }
  return message.content;
}
