import { load } from "js-yaml";
import type { Service } from "./dokploy";
import { detectServiceIntegrations } from "./service-integration-hints";
import { parseComposeVolumes } from "./compose-volumes";
import { parseComposePorts } from "./port-conflicts";
import { stripUrlCredentials } from "./url-credentials";
import { variableCount } from "./delete-impact";

/** Only service keys are needed by Networking; never pass the YAML to it. */
function composeServiceNames(file: string | null): string[] {
  if (!file) return [];
  const lines = file.split("\n");
  const start = lines.findIndex((line) => /^services:\s*(#.*)?$/.test(line));
  if (start === -1) return [];
  const names: string[] = [];
  let childIndent: number | null = null;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const indent = line.match(/^(\s*)/)![1].length;
    if (indent === 0) break;
    if (childIndent === null) childIndent = indent;
    if (indent !== childIndent) continue;
    const match = line.match(/^\s+([A-Za-z0-9._-]+):\s*(#.*)?$/);
    if (match) names.push(match[1]);
  }
  return names;
}

const redactUrl = (value: string | null) => value === null ? null : stripUrlCredentials(value);

/** Inline Compose variables may be absent from the stack's dotenv block. */
function composeEnvironmentKeys(file: string | null): string[] {
  if (!file) return [];
  const record = (value: unknown): Record<string, unknown> =>
    value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  try {
    const services = Object.values(record(record(load(file)).services));
    const keys: string[] = [];
    for (const environment of new Set(services.map((service) => record(service).environment))) {
      if (Array.isArray(environment)) {
        for (const entry of environment) {
          if (typeof entry === "string") keys.push(entry.split("=", 1)[0].trim());
        }
      } else {
        for (const name of Object.keys(record(environment))) keys.push(name);
      }
    }
    return keys;
  } catch {
    // Parser diagnostics may contain credentials.
    return [];
  }
}

/** Redact page props without changing the full services used on the server. */
export function redactServiceForClient(service: Service): Service {
  const base = {
    ...service,
    environmentVariableCount: service.environmentVariableCount ?? variableCount(service.env),
    integrationHints: service.integrationHints ?? detectServiceIntegrations(
      service.env, service.kind === "compose" ? composeEnvironmentKeys(service.composeFile) : [],
    ),
    env: null,
    // Safe boolean for onboarding; kept when an already-redacted service is redacted again.
    hasVariables: service.hasVariables ?? (service.env ?? "").split("\n").some((line) =>
      /^(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line.trim()),
    ),
    dockerImage: redactUrl(service.dockerImage),
  };
  if (base.kind === "compose") {
    return {
      ...base,
      composeFile: null,
      publishedPorts: parseComposePorts(base.composeFile),
      declaredVolumes: parseComposeVolumes(base.composeFile),
      serviceNames: composeServiceNames(base.composeFile),
      hasPostgres: /^[ \t]*image:[ \t]*["']?[^\n#"']*postgres/im.test(base.composeFile ?? ""),
    };
  }
  if (base.kind === "application") {
    return {
      ...base,
      webhookUrl: null,
      hasWebhook: Boolean(base.webhookUrl),
      repository: redactUrl(base.repository),
      gitUrl: redactUrl(base.gitUrl),
      registryUrl: redactUrl(base.registryUrl),
      redirects: base.redirects.map((redirect) => ({
        ...redirect,
        replacement: stripUrlCredentials(redirect.replacement),
      })),
      command: null,
      healthCheckSwarm: null,
    };
  }
  // Database commands have no client editor. databasePassword is handled by #134.
  return { ...base, command: null };
}
