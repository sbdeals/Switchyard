/** What this part does while nobody is looking. Called once, when the server starts. */
import "server-only";
import { refreshVoice, restVoice } from "./box";

const LOOK_EVERY_MS = 60_000;
const g = globalThis as unknown as { __switchyardVoiceRest?: NodeJS.Timeout };

export async function startVoice(): Promise<void> {
  clearInterval(g.__switchyardVoiceRest);
  g.__switchyardVoiceRest = setInterval(() => void restVoice().catch(() => {}), LOOK_EVERY_MS);
  g.__switchyardVoiceRest.unref();
  await refreshVoice();
}
