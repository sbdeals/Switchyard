/** Only the server configuration can select a host. Dokploy procedures are
 * dotted names, sometimes under trpc/, and IDs belong in the query string. */
export function dokployProcedureUrl(base: string, path: string): string {
  const split = path.indexOf("?");
  const route = split === -1 ? path : path.slice(0, split);
  const trpc = route.startsWith("trpc/");
  const procedure = trpc ? route.slice("trpc/".length) : route;
  if (!/^[A-Za-z]\w*\.[A-Za-z]\w*$/.test(procedure)) {
    throw new Error("Invalid Dokploy procedure.");
  }
  const url = new URL(base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Invalid Dokploy endpoint.");
  }
  const prefix = url.pathname.replace(/\/$/, "");
  url.pathname = `${prefix}/api/${trpc ? "trpc/" : ""}${encodeURIComponent(procedure)}`;
  if (split !== -1) url.search = new URLSearchParams(path.slice(split + 1)).toString();
  return url.href;
}
