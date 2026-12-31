/**
 * What of a question is passed on. Only what is known here: nothing that costs
 * extra, asks a dearer model, lets a third one read along, or that the other
 * side would refuse.
 */
import type { Brain } from "./brain";
import { WITH_BUDGET } from "./options";
import type { ActiveBrain } from "./types";

type Body = Record<string, unknown>;
interface Tool { type?: string; name?: string }

const FIELDS: Record<ActiveBrain["speaks"], readonly string[]> = {
  chat: ["messages", "tools", "tool_choice", "parallel_tool_calls", "stream", "stream_options", "max_tokens", "max_completion_tokens", "reasoning_effort", "response_format", "stop", "temperature", "top_p", "seed"],
  anthropic: ["messages", "system", "tools", "tool_choice", "max_tokens", "stream", "stop_sequences", "thinking", "output_config", "cache_control", "context_management"],
  responses: ["instructions", "input", "tools", "tool_choice", "parallel_tool_calls", "reasoning", "text", "include", "stream", "prompt_cache_key", "max_output_tokens", "truncation"],
  codex: ["instructions", "input", "tools", "tool_choice", "parallel_tool_calls", "reasoning", "text", "include", "prompt_cache_key"],
};

/** Tools that work in the program that asks. All others work at the company, and most of them cost extra. */
const HERE: Record<ActiveBrain["speaks"], RegExp> = {
  chat: /^function$/,
  anthropic: /^(custom|(bash|text_editor|memory|computer|computer_toolset)_\d+)$/,
  responses: /^(function|custom|namespace|local_shell|apply_patch)$/,
  codex: /^(function|custom|namespace|local_shell|apply_patch)$/,
};

/** The longest answer when nobody says how long it may be. Anthropic wants to hear a number. */
const USUAL = 32_000;

const least = (...numbers: unknown[]): number | undefined => {
  const known = numbers.filter((one): one is number => typeof one === "number" && one > 0);
  return known.length ? Math.min(...known) : undefined;
};

/** `most`: the longest answer the owner's limit still allows, in tokens. */
export function fit(brain: Brain, asked: Body, most: number | null): Body {
  const { speaks, model, maxOutput, options } = brain;
  const limit = least(most, options.output) ?? null;
  const body: Body = { model };
  for (const field of FIELDS[speaks]) if (asked[field] !== undefined) body[field] = asked[field];
  if (Array.isArray(body.tools)) {
    body.tools = (body.tools as Tool[]).filter(({ type }) => (type === undefined ? speaks === "anthropic" : HERE[speaks].test(type)));
    if (!(body.tools as Tool[]).length) { delete body.tools; delete body.tool_choice; delete body.parallel_tool_calls; }
  }
  if (speaks === "chat") return chat(brain, body, limit);
  if (speaks === "anthropic") return anthropic(brain, body, limit);
  if (options.reasoning !== "auto") body.reasoning = { ...body.reasoning as object, effort: options.reasoning };
  body.store = false;
  if (body.include) body.include = ["reasoning.encrypted_content"];
  if (speaks === "codex") return { ...body, stream: true, input: spelledOut(body.input) };
  const longest = least(asked.max_output_tokens, limit);
  if (longest) body.max_output_tokens = least(longest, maxOutput);
  return body;
}

function chat({ id, local, maxOutput, options }: Brain, body: Body, most: number | null): Body {
  if (body.stream === true) body.stream_options = { include_usage: true };
  // An omitted choice is already automatic. Some local servers reject this redundant field.
  if ((local || id === "peer") && body.tool_choice === "auto") delete body.tool_choice;
  if (options.reasoning !== "auto") body.reasoning_effort = options.reasoning;
  else if (local || id === "custom" || id === "peer") delete body.reasoning_effort;
  const field = body.max_completion_tokens === undefined ? "max_tokens" : "max_completion_tokens";
  const longest = least(body[field], most);
  if (longest) body[field] = least(longest, maxOutput);
  return shortNames(body);
}

/**
 * The assistant's engine puts this in front of the names of our tools. All of
 * our texts speak of them without it, and a small model does as they do: then
 * whatever it runs in knows no such tool, and drops the call without a word.
 */
const OURS = "mcp__switchyard__";
export const shortNames = <T>(body: T): T => JSON.parse(JSON.stringify(body).replaceAll(OURS, "")) as T;

/** Gives the assistant's engine its own names back while an answer runs through. */
export function longNames(tools: unknown): TransformStream<Uint8Array, Uint8Array> {
  const long = new Set([...JSON.stringify(tools ?? []).matchAll(new RegExp(`"name":"${OURS}(\\w+)"`, "g"))].map(([, name]) => name));
  return rewriting((text) => text.replace(/"name":\s*"(\w+)"/g, (as, name: string) => (long.has(name) ? `"name":"${OURS}${name}"` : as)));
}

/** Only whole lines: a word can arrive in two parts. `atOnce`: all of it at the end, for an answer that isn't written line by line. */
export function rewriting(rewrite: (text: string) => string, atOnce = false): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const written = (text: string) => new TextEncoder().encode(rewrite(text));
  let rest = "";
  return new TransformStream({
    transform(chunk, out) {
      const text = rest + decoder.decode(chunk, { stream: true });
      const lines = atOnce ? 0 : text.lastIndexOf("\n") + 1;
      rest = text.slice(lines);
      if (lines) out.enqueue(written(text.slice(0, lines)));
    },
    flush(out) { if (rest) out.enqueue(written(rest)); },
  });
}

function anthropic({ model, maxOutput, options }: Brain, body: Body, most: number | null): Body {
  body.max_tokens = least(body.max_tokens ?? USUAL, most, maxOutput);
  const thinking = body.thinking as { type?: string; budget_tokens?: number } | undefined;
  if (WITH_BUDGET.test(model)) {
    if (thinking && (thinking.type !== "enabled" || (thinking.budget_tokens ?? 0) >= (body.max_tokens as number))) delete body.thinking;
    const { effort, ...rest } = (body.output_config ?? {}) as { effort?: string };
    if (effort) body.output_config = rest;
    if (body.output_config && !Object.keys(body.output_config).length) delete body.output_config;
    return body;
  }
  if (options.reasoning !== "auto") {
    body.thinking = { type: "adaptive" };
    body.output_config = { ...body.output_config as object, effort: options.reasoning };
  } else if (thinking?.type === "enabled") body.thinking = { type: "adaptive" };
  else if (thinking?.type === "disabled") delete body.thinking;
  const choice = body.tool_choice as { type?: string } | undefined;
  if (choice && choice.type !== "auto" && choice.type !== "none") body.tool_choice = { type: "auto" };
  return body;
}

/** The plan wants every text with its kind. */
function spelledOut(input: unknown): unknown {
  if (typeof input === "string") return [{ role: "user", content: [{ type: "input_text", text: input }] }];
  if (!Array.isArray(input)) return input;
  return (input as { role?: string; content?: unknown }[]).map((item) => (
    typeof item.content === "string" && item.role ? { ...item, content: [{ type: item.role === "assistant" ? "output_text" : "input_text", text: item.content }] } : item
  ));
}
