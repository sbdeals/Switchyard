/** Finds what somebody means among the names that there are. People and AIs write "papr boat" and "the lamp in the bedroom". */

const tidy = (words: string) => words.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
export const sameName = (a: string, b: string): boolean => tidy(a) === tidy(b);
export const wordsOf = (text: string): string[] => tidy(text).split(" ").filter(Boolean);
const FILLERS = new Set(["the", "a", "an", "in", "on", "of", "my", "our", "please"]);
const words = (text: string, more: readonly string[]) => { const all = tidy(text).split(" "); const left = all.filter((word) => !FILLERS.has(word) && !more.includes(word)); return left.length ? left : all; };

function threes(text: string): Set<string> {
  const padded = ` ${text} `;
  return new Set(Array.from({ length: Math.max(1, padded.length - 2) }, (_, i) => padded.slice(i, i + 3)));
}

const ENOUGH = 0.35;
/** So much worse than the best one: not meant. */
const BEHIND = 0.12;

/**
 * The ones that fit equally well, usually one. Empty: nothing fits. `fillers`
 * are words that say nothing here, such as "film" among films.
 */
export function meantBy<T>(wish: string, all: readonly T[], nameOf: (one: T) => string, fillers: readonly string[] = []): T[] {
  const same = all.filter((one) => sameName(nameOf(one), wish));
  if (same.length) return same;
  const parts = threes(words(wish, fillers).join(" "));
  const scored = all.map((one) => {
    const name = threes(words(nameOf(one), fillers).join(" "));
    const shared = [...parts].filter((three) => name.has(three)).length;
    // A little for how much of the name was said, so that "lamp" prefers "Lamp" to "Lamp on the terrace".
    return { one, fits: shared / parts.size, score: shared / parts.size + 0.1 * (shared / name.size) };
  }).filter(({ fits }) => fits >= ENOUGH).sort((a, b) => b.score - a.score);
  return scored.filter(({ score }) => score >= scored[0].score - BEHIND).map(({ one }) => one);
}

/** "A, B or C" */
export const oneOf = (names: readonly string[]): string => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`);
