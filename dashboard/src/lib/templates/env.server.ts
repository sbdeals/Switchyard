import "server-only";
import { randomBytes } from "node:crypto";
import { normalizeAiEndpoint } from "../ai-endpoint";
import type { CuratedTemplate, SecretGenerator } from "./types";

function generateSecret(generator: SecretGenerator): string {
  switch (generator) {
    case "hex32": return randomBytes(16).toString("hex");
    case "hex64": return randomBytes(32).toString("hex");
    case "base64_32": return randomBytes(32).toString("base64");
    case "alnum24":
    case "alnum32": {
      // Reject the two non-alphanumeric base64 symbols without modulo bias.
      const length = generator === "alnum24" ? 24 : 32;
      let value = "";
      while (value.length < length) value += randomBytes(30).toString("base64").replace(/[^A-Za-z0-9]/g, "");
      return value.slice(0, length);
    }
  }
}

/** Only catalog keys may be set. A deployment always gets fresh generated credentials. */
export function renderCuratedTemplateEnv(
  template: CuratedTemplate,
  overrides: Readonly<Record<string, string>> = {},
): string {
  for (const key of Object.keys(overrides)) {
    const field = template.envSpec.find((spec) => spec.key === key);
    if (!field || field.generator) throw new Error("Unknown or generated template variable.");
  }
  return template.envSpec.map(({ key, generator, defaultValue, required }) => {
    const value = generator ? generateSecret(generator)
      : Object.hasOwn(overrides, key) ? overrides[key] : defaultValue ?? "";
    // Use a single literal line in both Dokploy and Compose. In particular,
    // never allow a second assignment, comment or shared-variable reference.
    if (typeof value !== "string" || value.length > 8192 || (required && !value)) {
      throw new Error(`Invalid value for ${key}.`);
    }
    if (key === "OLLAMA_BASE_URL" || key === "OPENAI_API_BASE") {
      try { normalizeAiEndpoint(value); }
      catch { throw new Error(`Invalid value for ${key}.`); }
    } else if (!/^[a-zA-Z0-9._:/@,+%=&?~-]*$/.test(value)) {
      throw new Error(`Invalid value for ${key}.`);
    }
    return `${key}=${value}`;
  }).join("\n");
}
