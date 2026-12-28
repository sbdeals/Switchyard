/** Log lines have any length, so each pattern must take time in proportion to the
 * text: start a match once per word, not at every letter.
 * `login`: what is left of the user and the password in a URL. */
function stripErrorCredentials(message: string, login: string): string {
  // Error prose may contain several quoted URLs, unlike a URL input field.
  // Find the "://" first and only then look back at the scheme before it.
  return message.replace(/(:(?<=[a-z][a-z\d+.-]*:)\/{1,2}|\/\/)[^/?#"'<>\\\r\n]*@([^/?#"'<>\\\s]*)/gi, `$1${login}$2`)
    .replace(/\/api\/deploy\/[^/\s"'<>?\\#]+/gi, "/api/deploy/***")
    .replace(/(\b(?:(?:proxy-)?authorization|set-cookie|cookie|x-api-key)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\r\n"'<>]+)/gi, "$1***")
    .replace(/(\bBearer\s+)(?:"[^"]*"|'[^']*'|[^\s"'<>]+)/gi, "$1***")
    .replace(/([?&](?:[a-z\d_-]*[_-])?(?:token|secret|password|api[_-]?key|auth(?:orization)?)=)[^&#\s"'<>\\]*/gi, "$1***")
    // Keep query parameters out of env matching so URL fragments survive. The
    // lookahead finds the value once, before the parts of a long name are tried.
    .replace(/((?:^|[^\w?&-])(?=\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>]))(?:[a-z\d_]*_)?(?:TOKEN|SECRET|(?:PG)?PASSWORD|PASSWD|PASSPHRASE|API_KEY|PRIVATE_KEY|ACCESS_KEY)(?:_[a-z\d_]*)?\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s"'<>]+)/gi, "$1***");
}

/** One value that can't be written in another way must not take all others with it. */
function rewritten(value: string, rewrite: (value: string) => string): string {
  try { return rewrite(value); } catch { return value; }
}

/** Everything but plain letters and digits can be written in another way. */
const SIGN = /(\\+|[^\w.-])/u;
const plain = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const hex = (number: number, digits: number) => number.toString(16).padStart(digits, "0").replace(/[a-f]/g, (letter) => `[${letter}${letter.toUpperCase()}]`);
const OWN: Record<string, string> = { " ": "\\+|%(?:25){0,3}2[bB]", "\n": "\\\\{1,8}n", "\r": "\\\\{1,8}r", "\t": "\\\\{1,8}t", "'": `'(?:\\\\'|"'")'` };

/** One sign, and what JSON ("\u0026"), an address ("%26"), a page ("&amp;") or a shell writes instead of it. */
function spelledSign(sign: string): string {
  const bytes = [...new TextEncoder().encode(sign)].map((byte) => `(?:%(?:25){0,3}|\\\\{1,8}x)${hex(byte, 2)}`).join("");
  const units = sign.split("").map((unit) => `\\\\{1,8}(?:u${hex(unit.charCodeAt(0), 4)}${unit <= "\xff" ? `|x${hex(unit.charCodeAt(0), 2)}` : ""})`).join("");
  return `(?:${OWN[sign] ? `${OWN[sign]}|` : ""}\\\\{0,8}${plain(sign)}|${bytes}|${units}|&(?:#\\w{1,6}|[A-Za-z]{2,8});)`;
}

/** Whole files and the like. Their lines are values of their own. */
const LONGEST_SPELLED = 1_000;

/** A pattern for a value in every usual spelling. */
export const spelled = (value: string): string => (value.length > LONGEST_SPELLED ? plain(value) : value.split(SIGN).map((part, i) => (i % 2 ? spelledSign(part) : plain(part))).join(""));

/** The longest part of a value that is the same in every spelling. It is quick to look for. */
export const coreOf = (value: string): string => value.split(SIGN).filter((_, i) => i % 2 === 0).sort((a, b) => b.length - a.length)[0] ?? "";

/** Takes a value out of a text, however it is spelled there. */
function remover(value: string): (text: string) => string {
  const core = coreOf(value);
  if (core === value) return (text) => text.replaceAll(value, "***");
  if (value.length > LONGEST_SPELLED) {
    const variants = [value, JSON.stringify(value).slice(1, -1), rewritten(value, encodeURIComponent)];
    return (text) => variants.reduce((rest, variant) => rest.replaceAll(variant, "***"), text);
  }
  let pattern: RegExp | undefined;
  return (text) => (text.includes(core) ? text.replace(pattern ??= RegExp(spelled(value), "gu"), "***") : text);
}

/** Prepare secret variants once when redacting many lines of output. */
export function createTextRedactor(secrets: readonly (string | null | undefined)[], fallback: string, login = "") {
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
          values.add(rewritten(credential, decodeURIComponent));
        }
      }
    }
    const variants = [...new Set([...values].flatMap((value) => [value, stripErrorCredentials(value, login)]))].sort((a, b) => b.length - a.length)
      .map((value) => ({ value, remove: remover(value) }));
    // The patterns take a space, a quote and the like for the end of a value, and would leave the rest.
    const first = variants.filter(({ value }) => coreOf(value) !== value && !value.includes("://"));
    return (text: string) => {
      let message = text;
      for (const { remove } of first) message = remove(message);
      // Remove structure before replacing values such as "https" or "deploy".
      message = stripErrorCredentials(message, login);
      for (const { remove } of variants) message = remove(message);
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
