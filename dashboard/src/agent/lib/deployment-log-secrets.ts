import { DEFAULT_SCHEMA, load } from "js-yaml";
import type { Service } from "./dokploy";
import { parseEnvironment } from "./validation";
import { entryLogSecrets, isSecretLogKey, storedLogSecrets, urlLogSecrets, type StoredVariables } from "./log-secret-policy";
import { linkedAppNames } from "./reference-environment";

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

/** Recover secret-bearing scalar candidates from failed Compose input without
 * promoting ordinary configuration words into literal log masks. */
function collectMalformedComposeValues(file: string, add: (value: unknown) => void) {
  let secretBlockIndent: number | null = null;
  for (const line of file.split(/\r?\n/)) {
    // Both patterns start once per word: a value can be one very long word.
    for (const [rest, scheme] of line.matchAll(/:(?<=([a-z][a-z\d+.-]*):)\/\/[^\s"'<>\]}]+/gi)) {
      for (const credential of urlLogSecrets(scheme + rest)) add(credential);
    }
    const indent = line.length - line.trimStart().length;
    if (line.trim() && secretBlockIndent !== null && indent <= secretBlockIndent) secretBlockIndent = null;
    const values: string[] = secretBlockIndent !== null ? [line] : [];
    for (const assignment of line.matchAll(/["']?(?<![\w.-])([\w.-]+)["']?\s*[:=]\s*("(?:\\.|[^"\\])*"?|'(?:''|[^'])*'?|[^,\[\]{}]*)/g)) {
      if (!isSecretLogKey(assignment[1])) continue;
      const value = assignment[2].trim();
      if (!value || /^[|>][-+\d]*$/.test(value)) secretBlockIndent = indent;
      else values.push(value);
    }
    // Keep complete scalar tails and individual lexical fragments. This covers
    // flow maps/lists, assignments, folded blocks and incomplete quoted values.
    const candidates = values.flatMap((value) => [value, ...value.split(/[:,=\[\]{}]/), ...value.split(/[\s:,=\[\]{}]+/)]);
    for (const raw of candidates) {
      const candidate = raw.trim().replace(/^-\s+/, "");
      if (!candidate) continue;
      add(candidate);
      const unquoted = candidate.replace(/^["']|["']$/g, "");
      add(unquoted);
      // Recover YAML/JSON escapes even when the document's closing quote or
      // flow delimiter is missing. Never expand variables or resolve aliases.
      for (const quoted of [`"${unquoted}"`, `'${unquoted}'`]) {
        try {
          const value: unknown = load(quoted, { schema: DEFAULT_SCHEMA });
          if (typeof value === "string") add(value);
        } catch { /* The literal and lexical fragments above remain protected. */ }
      }
    }
    // A quote after a backslash is mostly inside a string: don't search far from there.
    for (const match of values.join("\n").matchAll(/(?<!\\)"(?:\\.|[^"\\])*"|"(?:\\.|[^"\\]){0,99}"|'(?:''|[^'])*'/g)) {
      try {
        const value: unknown = load(match[0], { schema: DEFAULT_SCHEMA });
        if (typeof value === "string") add(value);
      } catch { /* Incomplete values were collected above. */ }
    }
  }
}

/** Dokploy's stored variables, with the references to other services filled in. Kept
 * beside the service, not in it: a service is also sent to the browser. On globalThis,
 * because Next builds this file several times and all of them must hide the same values. */
const filledInVariables = ((globalThis as unknown as { __switchyardFilledIn?: WeakMap<Service, StoredVariables> })
  .__switchyardFilledIn ??= new WeakMap<Service, StoredVariables>());

export function rememberFilledInVariables<T extends Service>(service: T, stored: StoredVariables): T {
  filledInVariables.set(service, stored);
  return service;
}

/** What Dokploy stores for a service, with all of its passwords. Never send it anywhere. */
export const storedRecord = (service: Service): StoredVariables => filledInVariables.get(service) ?? service;

/** The app name behind each name that the service's variables link to. */
export function rememberedAppNames(service: Service): Map<string, string> {
  return linkedAppNames(filledInVariables.get(service)?.env ?? "");
}

/** Server-resolved service values only; never send this list to a client. */
export function serviceLogSecrets(service: Service): string[] {
  const values = new Set(storedLogSecrets(storedRecord(service), (text) => parseEnvironment(text).variables));
  const add = (value: unknown) => {
    for (const secret of entryLogSecrets([["SECRET", value]])) values.add(secret);
  };
  const credentials = (value: string | null | undefined) => {
    for (const secret of urlLogSecrets(value)) values.add(secret);
  };
  credentials(service.dockerImage);
  if (service.kind === "application") {
    for (const url of [service.gitUrl, service.repository, service.registryUrl, service.webhookUrl]) credentials(url);
  }
  if (service.kind === "compose" && service.composeFile) {
    // Inline compose environment and build args can contain values absent from env.
    let document: Record<string, unknown>;
    try {
      document = record(load(service.composeFile, { schema: DEFAULT_SCHEMA }));
    } catch {
      collectMalformedComposeValues(service.composeFile, add);
      return [...values];
    }
    const assignments = (value: unknown) => {
      if (Array.isArray(value)) {
        for (const assignment of value) {
          if (typeof assignment !== "string" || !assignment.includes("=")) continue;
          const separator = assignment.indexOf("=");
          for (const secret of entryLogSecrets([[assignment.slice(0, separator), assignment.slice(separator + 1)]])) values.add(secret);
        }
      } else {
        for (const secret of entryLogSecrets(Object.entries(record(value)))) values.add(secret);
      }
    };
    for (const entry of Object.values(record(document.services))) {
      const composeService = record(entry);
      assignments(composeService.environment);
      assignments(record(composeService.build).args);
      if (typeof composeService.image === "string") credentials(composeService.image);
    }
    for (const secret of Object.values(record(document.secrets))) add(record(secret).content);
  }
  return [...values];
}
