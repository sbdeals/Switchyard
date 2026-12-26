import { isLogSecretValue } from "../log-secret-policy";
import { parseVariables } from "../shared-variables";

/** Add scalar values as well as the original blob. Build tools and SDKs may
 * print just one field, one line or the decoded credential from a URL. */
export function secretFragments(values: Iterable<string>): Set<string> {
  const secrets = new Set<string>();
  const add = (value: string) => {
    if (!value || secrets.has(value)) return;
    secrets.add(value);
    for (const part of value.split(/\r\n?|\n|\\[rn]/)) {
      if (part) secrets.add(part);
      if (part.trim()) secrets.add(part.trim());
    }
  };
  const scalar = (value: string) => {
    if (!value) return;
    add(value);
    let decoded = value;
    if (value.includes("%")) {
      try {
        decoded = decodeURIComponent(value);
        add(decoded);
      } catch { /* malformed encoding */ }
    }
    // A service may store a complete header yet log only the credential.
    for (const [, token] of decoded.matchAll(/\b(?:Bearer|Basic)\s+([^\s,;]+)/gi)) add(token);
    // Treat the sealed payload as sensitive even when an SDK strips the
    // surrounding reference syntax before including it in a diagnostic.
    for (const [, payload] of decoded.matchAll(/switchyard-ai-(?:key|saved):([\w-]+)/g)) add(payload);
    if (/\b(?:cookie|set-cookie)\s*:|\b(?:sid|session|session_token|token)=/i.test(decoded)) {
      for (const [, token] of decoded.matchAll(/=([^;,\s]+)/g)) add(token);
    }
    if (decoded.includes("://")) {
      try {
        const url = new URL(value.includes("://") ? value : decoded);
        // A URL can carry a token in place of userinfo. With an explicit
        // password, avoid masking every occurrence of a short username.
        const username = !url.password || isLogSecretValue(url.username) ? url.username : "";
        for (const part of [username, url.password, ...url.searchParams.values()]) {
          add(part);
          try { add(decodeURIComponent(part)); } catch { /* retain literal */ }
        }
      } catch {
        // Some drivers accept unescaped #, / or ? in the password. A URL
        // parser can reject the entire DSN even when it contains userinfo.
        const end = decoded.lastIndexOf("@");
        const start = decoded.indexOf("://") + 3;
        if (end > start) {
          const userinfo = decoded.slice(start, end);
          const colon = userinfo.indexOf(":");
          if (colon >= 0 && isLogSecretValue(userinfo.slice(0, colon))) add(userinfo.slice(0, colon));
          add(userinfo.slice(colon + 1));
        }
      }
    }
  };
  for (const value of values) {
    if (!value) continue;
    scalar(value);
    if (value.includes('"')) {
      // Recover individual JSON values even from incomplete or multiline input.
      for (const [, raw] of value.matchAll(/[:\[,]\s*("(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g)) {
        try { scalar(raw.startsWith('"') ? JSON.parse(raw) : raw); } catch { /* malformed escape */ }
      }
    }
  }
  return secrets;
}

/** Keep every declaration, including shadowed keys. Also cover malformed
 * dotenv and unquoted continuations ignored by dotenv's normal parser. */
export function variableSecrets(text: string | null | undefined): string[] {
  if (!text) return [];
  const values = parseVariables(text).map((entry) => entry.value);
  for (const raw of text.split(/\r\n?|\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    // An unquoted PEM/base64 continuation can look like EMPTY_NAME=.
    if (/^[\w-]+==$|^[a-z\d]{12,}=$/i.test(line)) values.push(line.split("=")[0]);
    const match = /^(?:export\s+)?[\w.-]+\s*(?:=|:\s)/.exec(line);
    const value = line.slice(match?.[0].length ?? 0).trim();
    if (value) values.push(value, value.replace(/^["'`]|["'`]$/g, ""));
  }
  return values;
}

/** Conservative fallback for malformed Compose documents and the standalone
 * MCP process, where the dashboard's YAML parser isn't present. */
export function composeSecrets(text: string | null | undefined): string[] {
  if (!text) return [];
  const values: string[] = [];
  let blockIndent: number | undefined;
  for (const line of text.split(/\r\n?|\n/)) {
    const indent = line.length - line.trimStart().length;
    if (blockIndent !== undefined && indent > blockIndent) {
      values.push(line.trim());
      continue;
    }
    if (!line.trim()) continue;
    blockIndent = undefined;
    for (const [, value] of line.matchAll(/(?<![\w.-])[\w.-]+["']?\s*[:=]\s*("(?:\\.|[^"\\])*"?|'(?:''|[^'])*'?|[^,[\]{}]*)/g)) {
      const scalar = value.trim();
      if (/^[|>][-+\d]*$/.test(scalar)) blockIndent = indent;
      else if (scalar) values.push(scalar.replace(/^["']|["']$/g, ""));
    }
  }
  return values;
}
