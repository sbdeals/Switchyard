/**
 * A page that shows news, a log or a terminal keeps one request open for hours.
 * Whether somebody may look was asked when it began. This asks again.
 */
import "server-only";

/** How long somebody who signed out or lost a right still sees what comes. */
export const ASK_AGAIN_MS = 30_000;

/** `ask` answers as at the beginning. Only a clear no counts: that Dokploy doesn't answer says nothing about the person. */
export function askAgain(ask: () => Promise<unknown>, letGo: (refused: Response) => void): () => void {
  let asking = false;
  let over = false;
  const timer = setInterval(async () => {
    if (asking) return;
    asking = true;
    const answer = await ask().catch(() => null);
    asking = false;
    if (over || !(answer instanceof Response) || (answer.status !== 401 && answer.status !== 403)) return;
    stop();
    letGo(answer);
  }, ASK_AGAIN_MS);
  const stop = () => { over = true; clearInterval(timer); };
  return stop;
}
