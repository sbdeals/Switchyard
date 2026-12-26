/** Log lines have any length, so each pattern must take time in proportion to the
 * text: start a match once per word, not at every letter. */
function stripErrorCredentials(message: string): string {
  // Error prose may contain several quoted URLs, unlike a URL input field.
  // Find the "://" first and only then look back at the scheme before it.
  return message.replace(/(:(?<=[a-z][a-z\d+.-]*:)\/{1,2}|\/\/)[^/?#"'<>\\\r\n]*@([^/?#"'<>\\\s]*)/gi, "$1$2")
    // The reference-source comment can encode original literal credentials.
    .replace(/# switchyard:reference-source:[^\r\n]*/g, "***")
    .replace(/\$\{\{switchyard-ai-key:[a-zA-Z0-9_-]+}}/g, "***")
    .replace(/\/api\/deploy\/[^/\s"'<>?\\#]+/gi, "/api/deploy/***")
    .replace(/(\b(?:(?:proxy-)?authorization|set-cookie|cookie|x-api-key)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\r\n"'<>]+)/gi, "$1***")
    .replace(/(\bBearer\s+)(?:"[^"]*"|'[^']*'|[^\s"'<>]+)/gi, "$1***")
    .replace(/([?&](?:[a-z\d_-]*[_-])?(?:token|secret|password|api[_-]?key|auth(?:orization)?)=)[^&#\s"'<>\\]*/gi, "$1***")
    // Keep query parameters out of env matching so URL fragments survive. The
    // lookahead finds the value once, before the parts of a long name are tried.
    .replace(/((?:^|[^\w?&-])(?=\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>]))(?:[a-z\d_]*_)?(?:TOKEN|SECRET|(?:PG)?PASSWORD|PASSWD|PASSPHRASE|API_KEY|PRIVATE_KEY|ACCESS_KEY)(?:_[a-z\d_]*)?\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s"'<>]+)/gi, "$1***");
}

/** Prepare secret variants once when redacting many lines of output. */
export function createTextRedactor(secrets: readonly (string | null | undefined)[], fallback: string) {
  try {
    const values = new Set<string>();
    for (const secret of secrets) {
      if (!secret) continue;
      if (typeof secret !== "string") return () => fallback;
      values.add(secret);
      // A backend can echo just the password from a submitted/preserved URL.
      let url: URL;
      try { url = new URL(secret); } catch { continue; }
      for (const credential of [url.username, url.password]) {
        if (credential) {
          values.add(credential);
          values.add(decodeURIComponent(credential));
        }
      }
    }
    const variants = new Set([...values].flatMap((value) => [
      value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value),
    ]).flatMap((value) => [value, stripErrorCredentials(value)]).sort((a, b) => b.length - a.length));
    // The patterns take a space, a quote and the like for the end of a value, and would leave the rest.
    const first = [...variants].filter((value) => /[\s"'<>&#?\\/@]/.test(value) && !value.includes("://"));
    return (text: string) => {
      let message = text;
      for (const value of first) message = message.replaceAll(value, "***");
      // Remove structure before replacing values such as "https" or "deploy".
      message = stripErrorCredentials(message);
      for (const value of variants) message = message.replaceAll(value, "***");
      return message;
    };
  } catch {
    return () => fallback;
  }
}

/** Keep useful diagnostics without echoing credentials or submitted secrets.
 * The secrets are prepared once, so one redactor can handle many lines. */
export function createErrorRedactor(secrets: readonly (string | null | undefined)[], fallback: string) {
  const redact = createTextRedactor(secrets, fallback);
  return (error: unknown): string => {
    try {
      const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
      if (!message.trim()) return fallback;
      // A truncated backend body may only contain part of a submitted secret.
      const body = message.match(/^Dokploy .+ failed \(\d+\): ([\s\S]*)$/)?.[1];
      if (body && body.length >= 300) return fallback;
      return redact(message) || fallback;
    } catch {
      return fallback;
    }
  };
}

export function redactErrorMessage(
  error: unknown,
  fallback: string,
  secrets: readonly (string | null | undefined)[] = [],
): string {
  return createErrorRedactor(secrets, fallback)(error);
}
