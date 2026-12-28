/** Labels for a stand-in that leads the visitors of a page to another address of it. Plain rules, no Docker. */

/** The router tries the longest rule first, unless it is told otherwise. This is ahead of all of them. */
const AHEAD = 1_000_000;

/** The same routes as `labels` once more, before the others, and straight to `address`. */
export function detour(labels: Record<string, string>, address: string): Record<string, string> {
  const result: Record<string, string> = { "traefik.enable": "true" };
  for (const [label, value] of Object.entries(labels)) {
    const [, kind, name, option] = /^traefik\.http\.(routers|services)\.([^.]+)\.(.+)$/.exec(label) ?? [];
    if (!option || option === "priority" || option === "loadbalancer.server.scheme") continue;
    const own = (service: string) => `traefik.http.${kind}.${service}-detour`;
    if (option === "loadbalancer.server.port") {
      result[`${own(name)}.loadbalancer.server.url`] = `${labels[`traefik.http.services.${name}.loadbalancer.server.scheme`] ?? "http"}://${address}:${value}`;
      continue;
    }
    // One that is defined somewhere else ("auth@file") stays what it is.
    const isOurs = option === "service" && Object.keys(labels).some((one) => one.startsWith(`traefik.http.services.${value}.`));
    result[`${own(name)}.${option}`] = isOurs ? `${value}-detour` : value;
    // The order among them stays: "/api" before "/".
    if (option === "rule") result[`${own(name)}.priority`] = String(AHEAD + (Number(labels[`traefik.http.routers.${name}.priority`]) || value.length));
  }
  return result;
}
