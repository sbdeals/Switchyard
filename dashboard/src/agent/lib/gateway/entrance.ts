/**
 * The entrance for programs: other assistants and Switchyard's own door. They
 * come with a key and never with a browser, so every sign of a browser means
 * that a web page is trying to use somebody's network position.
 *
 * Runs in src/proxy.ts for every request, so nothing from Node may be imported.
 */

/** Signs of a browser. Not sec-fetch-mode: programs written with Node send that one too. */
const BROWSER = ["cookie", "origin", "sec-fetch-site", "next-action"] as const;

export const NEEDS_KEY = "A key is missing. The owner makes one in Switchyard under Settings, Other assistants.";
export const WRONG_KEY = "This key doesn't work. Copy the whole line once more, or make a new key in Switchyard under Settings, Other assistants.";

export function isGatewayPath(pathname: string): boolean {
  return pathname === "/api/agent/mcp" || pathname === "/api/agent/door/mcp" ||
    pathname.startsWith("/api/agent/door/model/");
}

/** Where an assistant sends the code of an app. The address itself is the key, and works once. */
export const isUploadPath = (pathname: string): boolean => /^\/api\/agent\/mcp\/upload\/[\w-]{43}$/.test(pathname);

const shownIn = (headers: Headers) => headers.get("authorization") ?? headers.get("x-api-key") ?? "";

/**
 * The key of a request, or null if what it shows is none. People paste theirs
 * twice, with quotes or without the word in front, and that is not worth an
 * error. Whether it is a real one is checked in the route.
 */
export function keyOf(headers: Headers): string | null {
  const shown = shownIn(headers);
  return /swy_[\w-]{43}/.exec(shown)?.[0] ?? /^(?:Bearer )?([\w-]{20,512})$/.exec(shown)?.[1] ?? null;
}

export function gatewayRefusal(headers: Headers, needsKey = true): { status: 401 | 403; error: string } | null {
  if (BROWSER.some((name) => headers.has(name))) return { status: 403, error: "This address is for programs, not for web pages." };
  return !needsKey || shownIn(headers) ? null : { status: 401, error: NEEDS_KEY };
}
