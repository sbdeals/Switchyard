import "server-only";

export type SignIn = { session: string; trusted?: string } | { pending: string };

/** Ignore expired cookies and keep the name/value pair without attributes. */
export function authCookies(headers: Headers): string[] {
  return (headers.get("set-cookie") ?? "").split(/,(?=[^;]+=[^;]+)/)
    .map((cookie) => cookie.split(";")[0].trim()).filter((cookie) => /=./.test(cookie));
}

/** Only the upstream session goes in the dashboard cookie. Challenge and
 * device cookies have independent lifetimes and are scoped to /login. */
export function sortCookies(cookies: string[]): { session?: string; pending?: string; trusted?: string } {
  const named = (name: string) => (cookie: string) => cookie.split("=")[0].endsWith(name);
  const challenge = named("two_factor");
  const device = named("trust_device");
  const pending = cookies.find(challenge);
  const trusted = cookies.find(device);
  const session = cookies.filter((cookie) => !challenge(cookie) && !device(cookie)).join("; ");
  return { ...(session && { session }), ...(pending && { pending }), ...(trusted && { trusted }) };
}
