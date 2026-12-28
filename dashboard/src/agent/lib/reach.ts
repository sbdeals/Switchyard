/** Whether this page still reaches Switchyard. Whoever gets no answer says so here; then it is asked until it is back. */

const ASK_MS = 3_000;
const ANSWERS_WITHIN_MS = 5_000;
/** An update, or a line that is cut for a moment, is no reason to alarm anybody. */
const PATIENCE_MS = 8_000;

export const NOBODY_THERE = "Switchyard doesn't answer right now. Try again in a minute. If it stays like this, restart the computer it runs on.";

/** When it was missed first. 0: all is well. */
let missed = 0;
let away: number | null = null;
const listeners = new Set<() => void>();
const say = (since: number | null) => { away = since; listeners.forEach((listener) => listener()); };

async function ask(): Promise<void> {
  const late = new AbortController();
  const timer = setTimeout(() => late.abort(), ANSWERS_WITHIN_MS);
  const there = await fetch("/api/health", { cache: "no-store", signal: late.signal }).then(({ ok }) => ok, () => false);
  clearTimeout(timer);
  if (there) {
    missed = 0;
    if (away !== null) say(null);
    return;
  }
  if (away === null && Date.now() - missed >= PATIENCE_MS) say(missed);
  setTimeout(() => void ask(), ASK_MS);
}

/** Something this page asked for didn't come. That can have other reasons, too. */
export function noAnswer(): void {
  if (missed) return;
  missed = Date.now();
  void ask();
}

/** Since when nobody answers, or null. */
export const awaySince = (): number | null => away;

export function subscribeReach(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
