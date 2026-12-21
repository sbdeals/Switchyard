import { stripUrlCredentials } from "./url-credentials";

function stripErrorCredentials(message: string): string {
  // Error prose may contain several quoted URLs, unlike a URL input field.
  // These delimiters are necessary for every URL matched below. Avoid scanning
  // long plain build-log lines for a scheme at each possible starting position.
  const withoutUserinfo = message.includes("@") && (message.includes(":/") || message.includes("//")) ? message.replace(
    /(?:[a-z][a-z\d+.-]*:\/{1,2}|\/\/)[^/?#"'<>\\\r\n]*@[^/?#"'<>\\\s]*/gi,
    stripUrlCredentials,
  ) : message;
  return withoutUserinfo.replace(/\/api\/deploy\/[^/\s"'<>?\\#]+/gi, "/api/deploy/***")
    .replace(/(\b(?:(?:proxy-)?authorization|set-cookie|cookie|x-api-key)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\r\n"'<>]+)/gi, "$1***")
    .replace(/(\bBearer\s+)(?:"[^"]*"|'[^']*'|[^\s"'<>]+)/gi, "$1***")
    .replace(/([?&](?:[a-z\d_-]*[_-])?(?:token|secret|password|api[_-]?key|auth(?:orization)?)=)[^&#\s"'<>\\]*/gi, "$1***")
    // Keep query parameters out of env matching so URL fragments survive.
    .replace(/((?:^|[^\w?&-])(?:[a-z\d_]*_)?(?:TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY|ACCESS_KEY)(?:_[a-z\d_]*)?\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s"'<>]+)/gi, "$1***");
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
    return (text: string) => {
      // Remove structure before replacing values such as "https" or "deploy".
      let message = stripErrorCredentials(text);
      for (const value of variants) message = message.replaceAll(value, "***");
      return message;
    };
  } catch {
    return () => fallback;
  }
}

/** Keep useful diagnostics without echoing credentials or submitted secrets. */
export function redactErrorMessage(
  error: unknown,
  fallback: string,
  secrets: readonly (string | null | undefined)[] = [],
): string {
  try {
    const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
    if (!message.trim()) return fallback;
    // A truncated backend body may only contain part of a submitted secret.
    const body = message.match(/^Dokploy .+ failed \(\d+\): ([\s\S]*)$/)?.[1];
    if (body && body.length >= 300) return fallback;
    return createTextRedactor(secrets, fallback)(message) || fallback;
  } catch {
    return fallback;
  }
}
