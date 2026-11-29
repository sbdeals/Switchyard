import { DEFAULT_SCHEMA, load } from "js-yaml";
import type { Service } from "./dokploy";
import { parseEnvironment } from "./validation";

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

/** Invalid YAML is a common deployment failure; retain diagnostics but over-redact
 * candidate inline values instead of relying on a successfully parsed document. */
function collectMalformedComposeValues(file: string, add: (value: unknown) => void) {
  for (const line of file.split(/\r?\n/)) {
    // Keep complete scalar tails and individual lexical fragments. This covers
    // flow maps/lists, assignments, folded blocks and incomplete quoted values.
    const candidates = [line, ...line.split(/[:,=\[\]{}]/), ...line.split(/[\s:,=\[\]{}]+/)];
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
    for (const match of line.matchAll(/"(?:\\.|[^"\\])*"|'(?:''|[^'])*'/g)) {
      try {
        const value: unknown = load(match[0], { schema: DEFAULT_SCHEMA });
        if (typeof value === "string") add(value);
      } catch { /* Incomplete values were collected above. */ }
    }
  }
}

/** Server-resolved service values only; never send this list to a client. */
export function serviceLogSecrets(service: Service): string[] {
  const values = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== "string" || !value) return;
    values.add(value);
    // Runtime records arrive one line at a time; scrub multiline credentials too.
    for (const line of value.split(/\r?\n/)) if (line) values.add(line);
  };
  const credentials = (value: string | null | undefined) => {
    if (!value) return;
    try {
      const url = new URL(value);
      for (const credential of [url.username, url.password]) {
        if (credential) { add(credential); add(decodeURIComponent(credential)); }
      }
      for (const [key, secret] of url.searchParams) {
        if (/token|secret|password|key|auth/i.test(key)) add(secret);
      }
      const webhook = url.pathname.match(/\/api\/deploy\/([^/]+)/)?.[1];
      if (webhook) add(webhook);
    } catch { /* Invalid URLs are still covered by structural log redaction. */ }
  };
  for (const value of parseEnvironment(service.env ?? "").variables.values()) add(value);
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
          if (typeof assignment === "string" && assignment.includes("=")) add(assignment.slice(assignment.indexOf("=") + 1));
        }
      } else {
        for (const item of Object.values(record(value))) {
          if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") add(String(item));
        }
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
