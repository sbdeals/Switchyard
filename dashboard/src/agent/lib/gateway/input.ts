/** Reads what an AI sent into the shape a tool expects. */
import type { InputSchema, Property } from "./types";

/**
 * Small local models get the names right and the shapes nearly right: "5" for
 * 5, or a list as one text. What can only mean one thing is accepted.
 */
function read(property: Property, value: unknown): { value: unknown } | { problem: string } {
  switch (property.type) {
    case "string": {
      const text = typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : null;
      if (text === null) return { problem: "must be text" };
      const longest = property.maxLength ?? 4_000;
      if (text.length > longest) return { problem: `is too long (at most ${longest} characters)` };
      if (property.enum) {
        const said = text.trim().toLowerCase();
        const same = property.enum.filter((one) => one.toLowerCase() === said);
        // "claude" is Claude Code.
        const [match, ...more] = same.length ? same : property.enum.filter((one) => one.toLowerCase().startsWith(`${said} `));
        return match === undefined || more.length ? { problem: `must be one of: ${property.enum.join(", ")}` } : { value: match };
      }
      return { value: text };
    }
    case "integer":
    case "number": {
      const number = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
      if (!Number.isFinite(number) || (property.type === "integer" && !Number.isInteger(number))) return { problem: "must be a number" };
      return { value: number };
    }
    case "boolean":
      if (typeof value === "boolean") return { value };
      if (value === "true" || value === "false") return { value: value === "true" };
      return { problem: "must be true or false" };
    case "array": {
      let list = value;
      if (typeof list === "string") {
        const text = list.trim();
        try { list = text.startsWith("[") ? JSON.parse(text) : text.split(",").map((part) => part.trim()).filter(Boolean); } catch { /* below */ }
      }
      if (!Array.isArray(list) || list.some((item) => typeof item !== "string" && typeof item !== "number")) return { problem: "must be a list of texts" };
      if (list.length > 200) return { problem: "has too many entries" };
      return { value: list.map(String) };
    }
    case "object": {
      let object = value;
      if (typeof object === "string") {
        try { object = JSON.parse(object); } catch { /* below */ }
      }
      if (!object || typeof object !== "object" || Array.isArray(object)) return { problem: 'must be an object, for example {"NAME": "value"}' };
      const entries = Object.entries(object);
      const longest = property.maxLength ?? 50_000;
      if (JSON.stringify(object).length > longest) return { problem: `is too long (at most ${longest} characters)` };
      if (entries.some(([, item]) => item !== null && !["string", "number", "boolean"].includes(typeof item))) return { problem: "may only hold texts" };
      return { value: Object.fromEntries(entries.map(([key, item]) => [key, item === null ? "" : String(item)])) };
    }
  }
}

const NAMES_SAID = 5;

/** A sentence for the AI about what it gave and the tool can't use. Without it, it would believe that this was done, too. */
export function leftOut(tool: string, { properties }: InputSchema, raw: unknown): string {
  const names = Object.entries(raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {})
    .filter(([name, value]) => !Object.hasOwn(properties, name) && value !== null && value !== undefined && value !== "").map(([name]) => `“${name.slice(0, 40)}”`);
  if (!names.length) return "";
  const known = Object.keys(properties);
  return `Left out, because ${tool} doesn't know ${names.length > 1 ? "them" : "it"}: ${names.slice(0, NAMES_SAID).join(", ")}${names.length > NAMES_SAID ? ", …" : ""}. It ${known.length ? `only knows: ${known.join(", ")}` : "needs nothing"}.`;
}

/** Names the tool doesn't know are left out. The problem is a sentence for the AI. */
export function readInput(schema: InputSchema, raw: unknown): { input: Record<string, unknown> } | { problem: string } {
  const given = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const input: Record<string, unknown> = {};
  for (const [name, property] of Object.entries(schema.properties)) {
    const value = Object.hasOwn(given, name) ? given[name] : undefined;
    const empty = value === undefined || value === null || (value === "" && property.type !== "string");
    if (empty || (value === "" && schema.required?.includes(name))) {
      if (schema.required?.includes(name)) return { problem: `"${name}" is missing: ${property.description}.` };
      continue;
    }
    const result = read(property, value);
    if ("problem" in result) return { problem: `"${name}" ${result.problem}.` };
    input[name] = result.value;
  }
  return { input };
}
