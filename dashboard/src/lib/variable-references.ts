import { ENGINE_META, type Engine } from "./engines";
import type { SharedVariableKeys } from "./shared-variables";

/** No user-supplied values or connection strings cross the picker boundary. */
interface ReferenceService {
  name: string;
  appName: string;
  keys: string[];
  aliases?: string[];
  current?: boolean;
  engine?: Engine;
}

export interface ReferenceCatalog {
  services: ReferenceService[];
  nativeSelfKeys?: readonly string[];
  sharedLinked?: boolean;
}

export interface ReferenceCandidate {
  kind: "shared" | "service";
  expression: string;
  reference: string;
  source: string;
  preview: string;
  /** Previous service names and the consumer itself are for validation only. */
  suggest: boolean;
}

/** Offsets are for a single value, so malformed inputs need never be echoed. */
export function parseVariableReferences(value: string) {
  return Array.from(value.matchAll(/\$\{\{([^{}\r\n]*)(\}\})?/g), (match) => ({
    expression: match[1],
    start: match.index,
    end: match.index + match[0].length,
    complete: !!match[2],
  }));
}

/** Autocomplete the occurrence under the caret without dropping adjacent text. */
export function referenceCompletion(value: string, caret: number) {
  const start = value.lastIndexOf("${{", caret - 3);
  if (start < 0 || caret < start + 3 || caret > value.length) return null;
  const query = value.slice(start + 3, caret);
  if (/[{}\r\n]/.test(query) || /^(vault\.|switchyard-ai-)/.test(query)) return null;
  const tail = value.slice(caret).match(/^[^{}\r\n]*\}\}|^\}/)?.[0] ?? "";
  return { start, end: caret + tail.length, query: query.toLowerCase().trim() };
}

const mask = "••••••••";

/** Only derived, non-secret database endpoints can be shown in cleartext. */
export function maskedReferencePreview(service?: ReferenceService, key?: string): string {
  if (!service?.engine || !service.appName) return mask;
  const { engine, appName } = service;
  const port = ENGINE_META[engine].defaultPort;
  const prefix = { postgres: "PG", redis: "REDIS", mysql: "MYSQL", mariadb: "MYSQL", mongo: "MONGO" }[engine];
  if (key === prefix + "HOST") return appName;
  if (key === prefix + "PORT") return String(port);
  if (key !== (engine === "postgres" ? "DATABASE_URL" : prefix + "_URL")) return mask;
  const scheme = { postgres: "postgresql", redis: "redis", mysql: "mysql", mariadb: "mysql", mongo: "mongodb" }[engine];
  return `${scheme}://${mask}@${appName}:${port}/${mask}`;
}

/** Lowercase service names only. Dotenv keys and Dokploy scopes are exact. */
function identity(expression: string) {
  const dot = expression.lastIndexOf(".");
  if (dot < 1) return expression;
  return expression.slice(0, dot).trim().toLowerCase() + "." + expression.slice(dot + 1).trim();
}

export function buildReferenceCandidates(shared: SharedVariableKeys, catalog?: ReferenceCatalog) {
  const candidates: ReferenceCandidate[] = [];
  const add = (expression: string, source: string, service?: ReferenceService, key?: string, suggest = true) => {
    candidates.push({
      kind: service ? "service" : "shared",
      expression, reference: "${{" + expression + "}}", source,
      preview: maskedReferencePreview(service, key), suggest,
    });
  };
  const services = catalog?.services ?? [];
  const names = new Map<string, ReferenceService | null>();
  for (const service of services) {
    for (const alias of [service.name, service.appName]) {
      const key = alias.toLowerCase();
      names.set(key, names.has(key) && names.get(key) !== service ? null : service);
    }
  }
  // A remembered link is only eligible when the current name isn't unique.
  for (const service of services) {
    for (const alias of service.aliases ?? []) {
      if (!names.get(alias) && names.get(service.appName.toLowerCase()) === service) names.set(alias, service);
    }
  }
  if (catalog && !names.has("shared") && !catalog.sharedLinked) {
    const environment = new Set(shared.environment);
    for (const key of new Set([...shared.environment, ...shared.project])) {
      add("shared." + key, environment.has(key) ? "Environment" : "Project");
    }
  }
  for (const key of shared.environment) add("environment." + key, "Environment");
  for (const key of shared.project) add("project." + key, "Project");
  for (const [name, service] of names) {
    if (!service || !name || /[{}\r\n#]/.test(name)) continue;
    const alias = [service.name, service.appName].find((alias) => alias.toLowerCase() === name);
    for (const key of service.keys) {
      // Sibling keys split at the last dot. Explicit shared scopes support dots.
      if (key.includes(".")) continue;
      const expression = (alias ?? name) + "." + key;
      if (/^(project|environment|vault)\./.test(expression)) continue;
      add(expression, service.name, service, key, !!alias && !service.current);
    }
  }
  return candidates;
}

export interface ReferenceDiagnostic {
  variable: string;
  reference?: string;
  preview?: string;
  warning?: string;
  nativeShared?: boolean;
}

/** Check effective dotenv values only. Nested links are rechecked server-side at save. */
export function referenceDiagnostics(
  values: Record<string, string>, candidates: ReferenceCandidate[], catalog?: ReferenceCatalog,
) {
  const shared = new Map<string, ReferenceCandidate>();
  const services = new Map<string, ReferenceCandidate>();
  for (const candidate of candidates) {
    if (candidate.kind === "shared") shared.set(candidate.expression, candidate);
    else services.set(identity(candidate.expression), candidate);
  }
  const diagnostics: ReferenceDiagnostic[] = [];
  for (const [variable, value] of Object.entries(values)) {
    for (const { expression, complete } of parseVariableReferences(value)) {
      if (/^(vault\.|switchyard-ai-(key|saved):)/.test(expression)) continue;
      if (!complete || !expression) {
        diagnostics.push({ variable, warning: "Incomplete reference" });
        continue;
      }
      if (/^(project|environment)\./.test(expression)) {
        const reference = "${{" + expression + "}}";
        diagnostics.push({ variable, reference, nativeShared: true,
          ...(shared.has(expression) ? { preview: mask } : { warning: "Missing — deployment will fail" }),
        });
        continue;
      }
      if (Object.hasOwn(values, expression) || catalog?.nativeSelfKeys?.includes(expression)) {
        diagnostics.push({ variable, preview: mask });
        continue;
      }
      if (!catalog) continue;
      const candidate = shared.get(expression) ?? services.get(identity(expression));
      if (!candidate) {
        diagnostics.push({ variable, warning: "Unresolved reference" });
      } else {
        diagnostics.push({ variable, reference: candidate.reference, preview: candidate.preview });
      }
    }
  }
  return diagnostics;
}
