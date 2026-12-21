/** Values used for literal log masking must be plausible credentials, rather
 * than ordinary configuration such as ports, runtimes or deployment modes. */
const COMMON_VALUES = new Set([
  "true", "false", "null", "none", "undefined", "default", "enabled", "disabled",
  "production", "development", "staging", "testing", "localhost", "password", "secret",
  "public", "private", "postgres", "postgresql", "redis", "docker", "node", "server", "start",
]);

export function isSecretLogKey(key: string): boolean {
  const components = key.replace(/([a-z\d])([A-Z])/g, "$1_$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2").split(/[^a-z\d]+/i);
  return components.some((component) => /^(?:PASSWORDS?|SECRETS?|TOKENS?|KEYS?|PRIVATE|CREDENTIALS?|AUTH|AUTHORIZATION|AUTHENTICATION)$/i.test(component));
}

export function isLogSecretValue(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length >= 6 && !COMMON_VALUES.has(trimmed.toLowerCase())
    && !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed);
}

export function addLogSecretValue(values: Set<string>, value: unknown): void {
  if (!isLogSecretValue(value)) return;
  values.add(value);
  // Runtime records are redacted individually, so retain meaningful fragments.
  for (const fragment of value.split(/\r?\n/)) if (isLogSecretValue(fragment)) values.add(fragment);
}

/** Extract userinfo and secret query values without treating a public URL as a
 * secret or importing its common username as an unconditional mask. */
export function urlLogSecrets(value: string | null | undefined): string[] {
  if (!value) return [];
  let url: URL;
  try { url = new URL(value); } catch { return []; }
  const values = new Set<string>();
  const credential = (raw: string) => {
    let decoded = raw;
    try { decoded = decodeURIComponent(raw); } catch { /* Keep malformed text literal. */ }
    if (!isLogSecretValue(decoded)) return;
    addLogSecretValue(values, decoded);
    addLogSecretValue(values, raw);
  };
  credential(url.username);
  credential(url.password);
  for (const [key, secret] of url.searchParams) if (isSecretLogKey(key)) credential(secret);
  const webhook = url.pathname.match(/\/api\/deploy\/([^/]+)/)?.[1];
  if (webhook) credential(webhook);
  return [...values];
}

export function entryLogSecrets(entries: Iterable<readonly [string, unknown]>): string[] {
  const values = new Set<string>();
  for (const [key, value] of entries) {
    if (typeof value !== "string") continue;
    for (const credential of urlLogSecrets(value)) values.add(credential);
    // URL credential extraction is independent of the variable name (e.g.
    // DATABASE_URL). Do not feed a whole URL to a redactor that expands userinfo.
    const isUrl = /^[a-z][a-z\d+.-]*:\/\//i.test(value);
    if (!isUrl && isSecretLogKey(key)) addLogSecretValue(values, value);
  }
  return [...values];
}

/** Docker's resolved Env preserves literal values, including embedded '='. */
export function environmentLogSecrets(assignments: readonly string[]): string[] {
  return entryLogSecrets(assignments.flatMap((assignment): [string, string][] => {
    const separator = assignment.indexOf("=");
    return separator > 0 ? [[assignment.slice(0, separator), assignment.slice(separator + 1)]] : [];
  }));
}
