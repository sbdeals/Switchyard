import "server-only";
import { containsSwitchyardCredential } from "../../credential-pattern";
import type { DriverResult } from "../types";
import { isToolName, validateToolInput } from "./catalog";

const invalid = "Switchyard skipped an invalid tool request from the model.";
const objectStart = /^[ \t]*\{|\{\s*(?:\\?["']|tool\b|input\b)/im;
const requestField = /["'](?:tool|input|tool_calls?|function_call|arguments)["']\s*[:=]|^[ \t]*(?:tool|input)\s*[:=]/im;

// JSON.parse keeps only the last value of a repeated name. Count keys in
// the parsed objects and in the original JSON tokens to reject ambiguity,
// including escaped duplicates and duplicate entries in nested maps.
function parseObject(reply: string): Record<string, unknown> {
  let keys = 0;
  const value = JSON.parse(reply, (_, item) => {
    if (item && typeof item === "object" && !Array.isArray(item)) keys += Object.keys(item).length;
    return item;
  });
  for (const [, colon] of reply.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/g)) {
    if (colon) keys--;
  }
  if (keys || !value || typeof value !== "object" || Array.isArray(value)) throw new Error(invalid);
  return value;
}

/** Only call on a completed assistant reply. Never search for a request
 * inside prose, a code block, the question, or an earlier observation.
 * Ordinary answers go through the caller's normal redaction path. */
export function toolReply(reply: string, enabled: boolean, providerKey?: string): DriverResult | undefined {
  // Leave ordinary technical prose (e.g. a variable reference) alone.
  // Object-shaped or incomplete protocol output stays out of chat even
  // when embedded, escaped or surrounded by a Markdown fence.
  if (!objectStart.test(reply) && !requestField.test(reply)) return;
  if (!enabled) return { source: "external", text: "Tools were off for this turn. Switchyard skipped the request." };
  try {
    const request = parseObject(reply);
    if (Object.keys(request).length !== 2 || !Object.hasOwn(request, "tool") || !Object.hasOwn(request, "input")
      || !isToolName(request.tool)) throw new Error(invalid);
    const input = validateToolInput(request.tool, request.input);
    // Check decoded values too. A credential echoed using JSON escapes
    // must never become part of a review or an executable argument.
    const normalized = JSON.stringify(input);
    if (containsSwitchyardCredential(normalized) || (providerKey && normalized.includes(JSON.stringify(providerKey).slice(1, -1)))) {
      throw new Error(invalid);
    }
    return { source: "external", text: "", call: { name: request.tool, input } };
  } catch {
    // Parse and schema diagnostics can contain the model's raw arguments.
    return { source: "external", text: invalid };
  }
}
