/**
 * Next shows pages and routes only the headers of a request, so the way on
 * which it came (ways.ts) goes there.
 *
 * Runs in src/proxy.ts for every request, so nothing from Node may be imported.
 */
import type { Way } from "./ways";

export const WAY_HEADER = "x-switchyard-way";

/** A word that is made at every start and stands behind the way: programs can send this header too, but they don't know it. */
const g = globalThis as unknown as { __switchyardWays?: string };

/** False if it was made before. */
export function makeWord(): boolean {
  if (g.__switchyardWays) return false;
  g.__switchyardWays = crypto.randomUUID();
  return true;
}

export const written = (way: Way): string => `${way} ${g.__switchyardWays}`;

export function wayIn(headers: Pick<Headers, "get">): Way | undefined {
  const [way, word] = (headers.get(WAY_HEADER) ?? "").split(" ");
  return word && word === g.__switchyardWays ? way as Way : undefined;
}

/** Whether nobody has looked where this one comes from. */
export const isUnseen = (headers: Pick<Headers, "get">): boolean => g.__switchyardWays !== undefined && !wayIn(headers);
