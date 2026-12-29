/** What this part does while nobody is looking. Called once, when the server starts. */
import "server-only";
import { subscribe } from "../core/live";
import { removeKeeper } from "./box";
import { follow, forgetWords } from "./local";
import { keepSignedIn } from "./plan";
import { howItIs, tellState } from "./state";

const LOOK_MS = 10_000;
const SIGN_IN_MS = 6 * 60 * 60_000;

const g = globalThis as unknown as { __switchyardBrainClock?: { stop(): void } };

/** Nobody waits for it, so nobody else could say that it went wrong. */
const quietly = (work: () => Promise<void>) => void work().catch((error: unknown) => console.warn("[brain]", error instanceof Error ? error.message : error));

export function startModels(): void {
  if (g.__switchyardBrainClock) return;
  // Nobody knows yet whether it is still awake from before.
  howItIs({ stage: "waking", doing: "is waking up" });
  const clocks = [setInterval(quietly, LOOK_MS, follow), setInterval(quietly, SIGN_IN_MS, keepSignedIn)];
  for (const clock of clocks) clock.unref();
  const unsubscribe = subscribe((event) => {
    if (event.type === "job" && event.job.kind === "model") tellState();
    // Its name, the owner's rules and what it remembers stand in its instructions.
    if (event.type === "settings" && (event.area === "assistant" || event.area === "memory")) forgetWords();
  });
  g.__switchyardBrainClock = { stop() { clocks.forEach(clearInterval); unsubscribe(); } };
  // The one that gets models was left behind if Switchyard ended in the middle of a download.
  quietly(async () => { try { await removeKeeper(); } finally { await follow(); } });
  quietly(keepSignedIn);
}

/** For tests. */
export function stopModels(): void {
  g.__switchyardBrainClock?.stop();
  delete g.__switchyardBrainClock;
}
