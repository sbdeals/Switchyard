/** What an address becomes. `origin` when links to it also start in another way, like "http://shop.localhost:8080". */
export interface Moved { host: string; origin?: string }

const NAMES_IN_FRONT = "(?:[\\w-]+\\.)*";
const plain = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The addresses in a text that Dokploy made up, like "shop-ghost-1a2b3c-203-0-113-5.sslip.io", without names in front. */
export const madeUpHosts = (text: string): string[] => [...new Set(text.match(/[a-z0-9-]+\.(?:sslip\.io|traefik\.me)/gi) ?? [])];

/**
 * An app from the catalogue repeats its address in its variables, its compose file and its files: as a name, in a link,
 * or as a link to a variable that holds the name. Gives back what changes such a text.
 */
export function moveAddresses(moved: ReadonlyMap<string, Moved>, env: string): (text: string) => string {
  const old = [...moved.keys()].map(plain).join("|");
  const holding = [...env.matchAll(new RegExp(`^\\s*(\\w+)\\s*=\\s*(["']?)${NAMES_IN_FRONT}(${old})\\2\\s*$`, "gm"))];
  const variables = new Map(holding.map(([, name, , host]) => [name, moved.get(host)!]));
  const names = [...variables.keys()].join("|");
  const variable = names && `|\\$\\{(?:${names})(?:[:?-][^}]*)?\\}|\\$(?:${names})\\b`;
  // With another port it is a link to something else than the app's page.
  const link = new RegExp(`\\b(http|ws)s?://(${NAMES_IN_FRONT})(${old}${variable})(?!:\\d)`, "g");
  return (text) => text
    .replace(link, (all, scheme: string, front: string, at: string) => {
      const { origin } = moved.get(at) ?? variables.get(/\w+/.exec(at)![0])!;
      if (!origin) return all;
      const { protocol, port } = new URL(origin);
      return `${protocol.replace("http", scheme)}//${front}${at}${port && `:${port}`}`;
    })
    .replace(new RegExp(old, "g"), (host) => moved.get(host)!.host);
}
