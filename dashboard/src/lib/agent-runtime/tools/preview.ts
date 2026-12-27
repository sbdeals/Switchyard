import { toolRedactor } from "../../context-graph/redact";
import type { ToolRequest } from "../types";
import { isPrivateVariable } from "./private-variable";

const MASK = "[REDACTED]";

/** Display the complete, validated arguments. The original call is kept
 * separately for execution. Never parse this review back into a command. */
export function toolPreview(call: ToolRequest, redact: (text: string) => string): string {
  const { input } = call;
  const secrets = new Set<string>();
  if (call.name === "films_let_in" && typeof input.code === "string") secrets.add(input.code);
  for (const variables of [input.set, input.variables]) {
    if (!variables || typeof variables !== "object") continue;
    for (const [key, value] of Object.entries(variables)) {
      if (typeof value === "string" && (isPrivateVariable(key, value) || /cookie|session|^pwd$/i.test(key))) {
        secrets.add(value);
      }
    }
  }
  // Protect a private setting repeated under a different key or in a path.
  const extra = secrets.size ? toolRedactor([...secrets]) : undefined;
  const mask = (value: string) => secrets.has(value) ? MASK : extra ? extra(redact(value)) : redact(value);
  const preview = Object.fromEntries(Object.entries(input).map(([field, value]) => {
    if (typeof value === "string") return [field, mask(value)];
    if (Array.isArray(value)) return [field, value.map(mask)];
    if (!value || typeof value !== "object") return [field, value];
    // Catalog dictionaries contain only strings. Preserve every entry even
    // when two different paths become indistinguishable after masking.
    const dictionary: Record<string, string> = Object.create(null);
    let count = 0;
    for (const [key, item] of Object.entries(value)) {
      const base = mask(key);
      let name = base;
      while (Object.hasOwn(dictionary, name)) name = base + " (" + ++count + ")";
      dictionary[name] = mask(item);
    }
    return [field, dictionary];
  }));
  // JSON escapes C0 controls in strings. Escape bidi overrides, invisible
  // separators and remaining controls too, preserving the original code units.
  return JSON.stringify(preview, null, 2).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, character =>
    character === "\n" ? character : character.split("").map(c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")).join(""));
}
