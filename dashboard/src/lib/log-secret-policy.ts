/** Avoid inferring secrets from ordinary ports, runtimes and deployment modes. */
const COMMON_VALUES = new Set([
  "true", "false", "null", "none", "undefined", "default", "enabled", "disabled",
  "production", "development", "staging", "testing", "localhost", "password", "secret",
  "public", "private", "postgres", "postgresql", "redis", "docker", "node", "server", "start",
]);

/** Secret anywhere in a name, some of them also glued to another word: PGPASSWORD, apikey. */
const SECRET_WORD = /^(?:KEYS?|PRIVATE|AUTH|AUTHORIZATION|AUTHENTICATION)$|(?:PASSWORDS?|PASSWD|PASSPHRASE|SECRETS?|TOKENS?|CREDENTIALS?|(?:API|ACCESS|ENCRYPTION|MASTER|PRIVATE|SECRET)KEYS?)\d*$/i;
/** Secret only at the end of a name: DB_PASS and JWT, but not PASS_THROUGH and JWT_ISSUER. */
const SECRET_LAST_WORD = /^(?:(?:DB|ROOT|USER|ADMIN)?PASS|PASSCODE|PAT|PWD|JWT|SALT|SEED|MNEMONIC|CREDS)\d*$/i;
/** Words and numbers with separators, such as Order-Created-2024: a name, not a random part. */
const WORDS = /^(?:[A-Z]?[a-z]+|[A-Za-z]?\d+)(?:[-_.](?:[A-Z]?[a-z]+|[A-Za-z]?\d+))+$/;

export function isSecretLogKey(key: string): boolean {
  const components = key.replace(/([a-z\d])([A-Z])/g, "$1_$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2").split(/[^a-z\d]+/i);
  // PWD alone is the current folder, not a password.
  return components.some((component) => SECRET_WORD.test(component))
    || (SECRET_LAST_WORD.test(components.at(-1) ?? "") && !/^PWD$/i.test(key));
}

export function isLogSecretValue(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length >= 6 && !COMMON_VALUES.has(trimmed.toLowerCase())
    && !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed);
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
  const values = new Set<string>();
  const credential = (raw: string) => {
    let decoded = raw;
    try { decoded = decodeURIComponent(raw); } catch { /* Keep malformed text literal. */ }
    if (!isLogSecretValue(decoded)) return;
    addLogSecretValue(values, decoded);
    addLogSecretValue(values, raw);
  };
  let url: URL;
  try { url = new URL(value); } catch {
    // Database addresses can have several hosts, no host, or a password with "#" or "/".
    const password = /^[a-z][a-z\d+.-]*:\/\/[^\s:@/]*:([^\s/]+|\S+?)@/i.exec(value)?.[1];
    if (password) credential(password);
    return [...values];
  }
  credential(url.username);
  credential(url.password);
  for (const [key, secret] of url.searchParams) if (isSecretLogKey(key)) credential(secret);
  const webhook = url.pathname.match(/\/api\/deploy\/([^/]+)/)?.[1];
  if (webhook) credential(webhook);
  // Webhook addresses, such as Slack's and Discord's, contain a long random part.
  if (/^\w+:\/\/[^/]*hook|\/(?:web)?hooks?\//i.test(value)) {
    for (const part of url.pathname.split("/")) {
      if (part.length >= 16 && /[A-Z\d]/.test(part) && !WORDS.test(part)) credential(part);
    }
  }
  return [...values];
}

export function entryLogSecrets(entries: Iterable<readonly [string, unknown]>): string[] {
  const values = new Set<string>();
  for (const [key, value] of entries) {
    if (typeof value !== "string") continue;
    // Explicit API keys can also be short, numeric or URL-like credentials.
    if (value && /^(SWITCHYARD_AI|OPENAI|ANTHROPIC|DOKPLOY|SWITCHYARD_BLUEPRINT_LLM)_API_KEY$/i.test(key)) values.add(value);
    // Blueprint secret placeholders produce 16–128 random bytes in hex. A
    // consumer may choose any env name or embed the secret in a larger value.
    for (const [hex] of value.matchAll(/[a-f0-9]{32,}/gi)) {
      if (hex.length <= 256) values.add(hex);
    }
    for (const credential of urlLogSecrets(value)) values.add(credential);
    // URL credential extraction is independent of the variable name (e.g.
    // DATABASE_URL). Do not feed a whole URL to a redactor that expands userinfo.
    const isUrl = /^[a-z][a-z\d+.-]*:\/\//i.test(value);
    if (!isUrl && isSecretLogKey(key)) addLogSecretValue(values, value);
  }
  return [...values];
}

/** What Dokploy stores for a service and passes on to its build and its containers. */
export interface StoredVariables {
  env?: string | null;
  databasePassword?: string | null;
  databaseRootPassword?: string | null;
  buildArgs?: string | null;
  buildSecrets?: string | null;
  environment?: { env?: string | null; project?: { env?: string | null } | null } | null;
}

/** The secrets among them. Dokploy fills in shared variables only when it deploys. */
export function storedLogSecrets(
  stored: StoredVariables,
  parse: (text: string) => Iterable<readonly [string, string]>,
): string[] {
  const read = (text: string | null | undefined) => new Map(text ? parse(text) : []);
  const project = read(stored.environment?.project?.env);
  const environment = read(stored.environment?.env);
  const filledIn = (text: string | null | undefined) => [...read(text)].map(([key, value]): [string, string] => [
    key,
    value.replace(/\$\{\{(project|environment)\.(.*?)\}\}/g, (link: string, scope: string, name: string) =>
      (scope === "project" ? project : environment).get(name) ?? link),
  ]);
  const secrets = new Set(entryLogSecrets([
    ...project, ...environment, ...filledIn(stored.env), ...filledIn(stored.buildArgs),
  ]));
  for (const password of [stored.databasePassword, stored.databaseRootPassword]) {
    if (password) secrets.add(password);
  }
  // Build secrets are explicitly private, even a one-digit PIN or a common word.
  // Include each line because the CLI emits build output one line at a time.
  for (const [, value] of filledIn(stored.buildSecrets)) {
    if (!value) continue;
    secrets.add(value);
    for (const line of value.split(/\r\n?|\n/)) if (line) secrets.add(line);
    for (const credential of urlLogSecrets(value)) secrets.add(credential);
  }
  return [...secrets];
}

/** Docker's resolved Env preserves literal values, including embedded '='. */
export function environmentLogSecrets(assignments: readonly string[]): string[] {
  return entryLogSecrets(assignments.flatMap((assignment): [string, string][] => {
    const separator = assignment.indexOf("=");
    return separator > 0 ? [[assignment.slice(0, separator), assignment.slice(separator + 1)]] : [];
  }));
}
