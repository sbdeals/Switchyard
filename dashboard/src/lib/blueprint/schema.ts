import { JSON_SCHEMA, load } from "js-yaml";
import { z } from "zod/v3";
import { ENGINES } from "../engines.ts";
import { parseImageReference } from "../image-ref.ts";
import type { Blueprint, BlueprintInput, BlueprintIssue } from "./types.ts";

export class BlueprintError extends Error {
  constructor(readonly errors: BlueprintIssue[]) {
    super(`${errors[0]!.path}: ${errors[0]!.message}`);
    this.name = "BlueprintError";
  }
}

export function invalid(path: string, message: string): never {
  throw new BlueprintError([{ path, message }]);
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

export function validHost(value: string) {
  const labels = value.split(".");
  return value.length <= 253 && labels.length > 1 &&
    labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

export function httpUrl(value: string): URL | undefined {
  if (!/^https?:\/\/[^/?#@\\\s]+(?:[/?#]|$)/i.test(value) || /[\s\\]/.test(value)) return;
  try {
    const url = new URL(value);
    if (url.hostname && !url.username && !url.password) return url;
  } catch { /* Malformed input. Never echo the URL. */ }
}

export function validInput(type: BlueprintInput["type"], value: unknown) {
  if (typeof value === "boolean") return type === "boolean";
  if (typeof value === "number") return type === "number" && Number.isFinite(value);
  if (typeof value !== "string" || value.length > 8192 || /[\r\n\0]|\$\{\{/.test(value)) return false;
  switch (type) {
    case "boolean": return /^(true|false)$/.test(value);
    case "number": return /^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value) && Number.isFinite(Number(value));
    case "domain": return validHost(value);
    case "url": return !!httpUrl(value);
    case "email": return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
    default: return true;
  }
}

// Parse untrusted YAML using only JSON scalars. Limit the expanded tree before
// validation or serialization, including cyclic and repeated YAML aliases.
function decode(value: unknown): unknown {
  if (typeof value === "string") {
    if (value.length > 512_000) invalid("$", "Blueprint exceeds 512,000 characters.");
    try { value = load(value, { schema: JSON_SCHEMA }); }
    catch { invalid("$", "Invalid JSON or YAML. Check syntax and duplicate keys."); }
  }
  const seen = new Set<object>();
  let left = 20_000;
  let chars = 512_000;
  function visit(item: unknown, depth: number) {
    if (typeof item === "string") chars -= item.length;
    if (--left < 0 || depth > 24 || chars < 0) invalid("$", "Blueprint exceeds the size or depth limit.");
    if (!item || typeof item !== "object") return;
    if (seen.has(item)) invalid("$", "Circular YAML aliases are not supported.");
    seen.add(item);
    for (const [key, child] of Object.entries(item)) {
      if (["__proto__", "prototype", "constructor"].includes(key)) invalid("$", "Reserved object key.");
      chars -= key.length;
      visit(child, depth + 1);
    }
    seen.delete(item);
  }
  visit(value, 0);
  return value;
}

const text = (limit: number) => z.string().trim().min(1).max(limit).refine((v) => !v.includes("\0"), "Invalid text.");
const safeKey = (key: string) => !Object.hasOwn(Object.prototype, key) && key !== "prototype";
const id = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,62}$/).refine(
  (key) => safeKey(key) && !["input", "project", "environment", "vault"].includes(key), "Reserved resource ID.",
);
const variable = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,126}$/).refine(safeKey, "Reserved variable name.");
const port = z.number().int().min(1).max(65535);
const coordinate = z.number().finite().min(-100000).max(100000);
const image = text(1024).refine((v) => !!parseImageReference(v), "Invalid Docker image.");
const path = z.string().max(512).regex(/^\/[a-zA-Z0-9/_.~%-]*$/);
const scalar = z.union([z.string().max(8192).regex(/^[^\0\r\n]*$/), z.number().finite(), z.boolean()]);
const resource = {
  id, name: text(100).refine((v) => !/[{}\r\n]/.test(v), "Invalid resource name."),
  position: z.object({ x: coordinate, y: coordinate }).strict().optional(),
  notes: text(500).optional(),
  env: z.record(variable, scalar.transform(String)).refine((env) => Object.keys(env).length <= 128,
    "Use at most 128 environment variables.").optional(),
};

const source = z.discriminatedUnion("type", [
  z.object({ type: z.literal("docker"), image }).strict(),
  z.object({
    type: z.literal("github"),
    repo: z.string().max(256).regex(/^(?:https:\/\/github\.com\/)?[\w-]+\/[\w-][\w.-]*$/),
    branch: z.string().max(256).regex(/^[\w][\w./-]*$/).optional(),
  }).strict(),
  z.object({ type: z.literal("compose"), yaml: z.string().min(1).max(128_000).refine((file) => {
    try {
      const doc = decode(file);
      return isRecord(doc) && isRecord(doc.services) && Object.keys(doc.services).length > 0 &&
        Object.values(doc.services).every(isRecord) && !file.includes("${{");
    } catch { return false; }
  }, "Use Compose YAML with a services mapping. Put blueprint references in env.") }).strict(),
]);

const spec = z.object({
  version: z.literal(1),
  name: text(120),
  description: text(2048),
  archetype: text(100).optional(),
  tags: z.array(text(80)).max(32).optional(),
  inputs: z.array(z.object({
    key: variable, label: text(128), type: z.enum(["string", "url", "domain", "email", "secret", "number", "boolean"]),
    required: z.boolean().optional(), default: scalar.optional(),
    placeholder: text(512).optional(), description: text(1024).optional(),
  }).strict()).max(128).default([]),
  databases: z.array(z.object({
    ...resource, kind: z.enum(ENGINES), dockerImage: image.optional(),
    databaseName: z.string().regex(/^[\w-]{1,63}$/).optional(),
    databaseUser: z.string().regex(/^[\w-]{1,63}$/).optional(),
  }).strict()).max(32).default([]),
  services: z.array(z.object({
    ...resource, source, port: port.optional(),
    role: z.enum(["input", "ai", "worker", "api", "dashboard", "automation", "media", "web"]).optional(),
    healthCheck: z.object({
      path: path.optional(), port: port.optional(), intervalSeconds: z.number().int().min(1).max(86400).optional(),
    }).strict().optional(),
    domains: z.array(z.object({
      host: text(253), port: port.optional(), https: z.boolean().optional(), path: path.optional(),
    }).strict()).max(16).optional(),
    volumes: z.array(z.object({
      name: z.string().regex(/^[\w][\w.-]{0,63}$/),
      mountPath: path.refine((v) => !/^\/+$/.test(v) && !v.split("/").includes(".."), "Invalid mount path."),
    }).strict()).max(16).optional(),
  }).strict()).max(64).default([]),
  connections: z.array(z.object({
    from: id, to: id, label: text(128).optional(), protocol: text(32).optional(), envVar: variable.optional(),
  }).strict()).max(512).default([]),
  postDeployNotes: z.array(text(2048)).max(128).default([]),
}).strict();

export function parseBlueprint(raw: unknown): Blueprint {
  const result = spec.safeParse(decode(raw));
  if (!result.success) {
    // Default Zod messages can quote rejected values, including credentials.
    throw new BlueprintError(result.error.issues.slice(0, 25).map((issue) => ({
      path: issue.path.map((key) => /^[\w-]{1,128}$/.test(String(key)) ? key : "?").join(".") || "$",
      message: issue.code === "custom" ? issue.message
        : issue.code === "unrecognized_keys" ? "Unknown field. Check the v1 schema."
        : issue.code === "invalid_enum_value" ? `Expected one of ${issue.options.join(", ")}.`
        : issue.code === "invalid_type" ? `Expected ${issue.expected}.`
        : issue.path[0] === "version" ? "Expected blueprint version 1." : "Invalid value.",
    })));
  }
  const blueprint = result.data;
  if (!blueprint.services.length && !blueprint.databases.length) invalid("$", "Add a service or a database.");
  return blueprint;
}
