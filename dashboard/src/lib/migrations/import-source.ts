import { JSON_SCHEMA, load } from "js-yaml";
import { ConfigTomlParser } from "../config-as-code";
import { MAX_IMPORT_BYTES, providers, type MigrationInput, type Provider } from "./import-types";

export type Fields = Record<string, unknown>;

// Never expose a parser exception, YAML mark, or the offending field or value.
export class MigrationImportError extends Error {}

export function invalid(): never {
  throw new MigrationImportError("Invalid migration configuration. Check the provider, fields and supported syntax.");
}

export function isObject(value: unknown): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function fields(value: unknown): Fields {
  return isObject(value) ? value : invalid();
}

export function list(value: unknown): unknown[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : invalid();
}

const unsafeKeys = new Set(["__proto__", "prototype", "constructor", "<<"]);

/** Bound both the source and its expansion. Reject aliases, cycles and merge keys. */
function checkTree(root: Fields) {
  const seen = new Set<object>();
  let budget = MAX_IMPORT_BYTES * 2;
  let nodes = 8192;
  function visit(value: unknown, depth: number) {
    if (--nodes < 0 || depth > 24) invalid();
    if (typeof value === "string") {
      budget -= value.length;
      if (budget < 0 || value.includes("\0")) invalid();
    } else if (typeof value === "number" && !Number.isFinite(value)) invalid();
    else if (value && typeof value === "object") {
      if (seen.has(value)) invalid();
      seen.add(value);
      for (const [key, child] of Object.entries(value)) {
        budget -= key.length;
        if (budget < 0 || key.length > 256 || unsafeKeys.has(key) || key.includes("\0")) invalid();
        visit(child, depth + 1);
      }
    }
  }
  visit(root, 0);
}

function procfile(text: string): Fields {
  const processes: Fields = Object.create(null);
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([A-Za-z][\w-]{0,62}):([^\r\n\u2028\u2029]+)$/.exec(line);
    if (!match || !match[1] || !match[2] || Object.hasOwn(processes, match[1])) invalid();
    processes[match[1]] = match[2].trimStart();
  }
  return processes;
}

function inferProvider(root: Fields): Provider {
  if (Array.isArray(root.services)) {
    return root.services.some((item) => isObject(item) && (item.deploy || item.variables)) ? "railway" : "render";
  }
  if (isObject(root.services)) {
    const railway = Object.values(root.services).some((item) => isObject(item) &&
      (item.variables || (isObject(item.deploy) && ("startCommand" in item.deploy || "numReplicas" in item.deploy))
        || (isObject(item.build) && "builder" in item.build)));
    return railway ? "railway" : "compose";
  }
  if (Array.isArray(root.databases)) return "render";
  if ("deploy" in root || "variables" in root || (isObject(root.build) && "builder" in root.build)) return "railway";
  if ("framework" in root || "buildCommand" in root || "functions" in root || "crons" in root ||
      "redirects" in root || "routes" in root || "middleware" in root || (isObject(root.build) && "env" in root.build) ||
      "rewrites" in root || "builds" in root || "env" in root || "outputDirectory" in root) return "vercel";
  if ("build" in root) return "railway";
  throw new MigrationImportError("Cannot identify this configuration. Choose a provider or use its standard filename.");
}

function filenameProvider(filename: string): Provider | undefined {
  if (/^railway\.(json|toml)$/.test(filename)) return "railway";
  if (/^render\.ya?ml$/.test(filename)) return "render";
  if (/^(docker-)?compose\.ya?ml$/.test(filename)) return "compose";
  if (filename === "vercel.json") return "vercel";
  if (filename === "procfile") return "heroku";
}

function parseSource({ content, provider, filename }: MigrationInput): { provider: Provider; root: Fields } {
  if (typeof content !== "string" || !content.trim() || content.includes("\0") ||
      (provider !== undefined && !providers.includes(provider)) ||
      (filename !== undefined && (typeof filename !== "string" || filename.includes("..") ||
        !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(filename)))) invalid();
  if (content.length > MAX_IMPORT_BYTES || new TextEncoder().encode(content).length > MAX_IMPORT_BYTES) {
    throw new MigrationImportError("Configuration exceeds 64 KiB.");
  }
  const name = filename?.toLowerCase() ?? "";
  const hint = filenameProvider(name);
  if (provider && hint && hint !== provider) invalid();
  provider ??= hint;
  const text = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const first = text.split("\n").map((line) => line.trim()).find((line) => line && !line.startsWith("#")) ?? "";
  let root: Fields;
  if (provider === "heroku" || (!provider && /^(web|worker|release|clock|cron):\s*\S/.test(first))) {
    provider = "heroku";
    root = procfile(text);
  } else if (name.endsWith(".toml") || (!name.endsWith(".json") && (first.startsWith("[") || /^[\w.-]+\s*=/.test(first)))) {
    if (provider && provider !== "railway") invalid();
    provider = "railway";
    root = new ConfigTomlParser(text).parse();
  } else if (name.endsWith(".json") || first.startsWith("{") || provider === "railway" || provider === "vercel") {
    root = fields(JSON.parse(text));
  } else {
    // Reject anchors during parsing, including scalar aliases which otherwise
    // let literal credentials surface as volume or service identifiers.
    const options = {
      schema: JSON_SCHEMA, maxDepth: 24, maxTotalMergeKeys: 0,
      listener(event: string, state: { anchor: string | null }) {
        if (event === "close" && state.anchor != null) invalid();
      },
    };
    root = fields(load(text, options));
  }
  checkTree(root);
  return { provider: provider ?? inferProvider(root), root };
}

export function readSource(input: MigrationInput): { provider: Provider; root: Fields } {
  try {
    return parseSource(input);
  } catch (error) {
    // JSON, YAML and TOML errors can contain excerpts of the source.
    if (error instanceof MigrationImportError) throw error;
    return invalid();
  }
}
