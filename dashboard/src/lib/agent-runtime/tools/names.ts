/** Match human-readable names, keeping close ties so callers can ask for clarification. */
const normalize = (text: string) => text.toLowerCase().normalize("NFKD")
  .replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
export const sameName = (a: string, b: string): boolean => normalize(a) === normalize(b);
export const wordsOf = (text: string): string[] => normalize(text).split(" ").filter(Boolean);
export const oneOf = (names: readonly string[]): string =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;

const fillers = new Set(["the", "a", "an", "in", "on", "of", "my", "our", "please"]);

function trigrams(text: string, ignore: readonly string[]) {
  const words = wordsOf(text);
  const significant = words.filter((word) => !fillers.has(word) && !ignore.includes(word));
  const padded = ` ${(significant.length ? significant : words).join(" ")} `;
  const result = new Set<string>();
  for (let i = 0; i + 2 < padded.length; i++) result.add(padded.slice(i, i + 3));
  return result;
}

export function meantBy<T>(
  wish: string, all: readonly T[], nameOf: (one: T) => string, ignore: readonly string[] = [],
): T[] {
  const parts = trigrams(wish, ignore);
  if (!parts.size) return [];
  const same = all.filter((one) => sameName(nameOf(one), wish));
  if (same.length) return same;
  const scored = all.flatMap((one) => {
    const name = trigrams(nameOf(one), ignore);
    let shared = 0;
    for (const part of parts) if (name.has(part)) shared++;
    const coverage = shared / parts.size;
    // A small preference for matches accounting for more of the candidate name.
    return coverage < 0.35 ? [] : [{ one, score: coverage + 0.1 * shared / name.size }];
  }).sort((a, b) => b.score - a.score);
  return scored.filter(({ score }) => score >= scored[0].score - 0.12).map(({ one }) => one);
}
