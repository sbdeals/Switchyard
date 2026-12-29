import { knownNames } from "@/agent/lib/core/names";
import { answer, forOwner, Refusal } from "@/agent/lib/core/route";
import { getSettings } from "@/agent/lib/core/settings";
import { askVoice } from "@/agent/lib/voice/box";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MOST_BYTES = 300 * 16_000 * 2;
const MOST_NAMES = 500;

/**
 * POST sound: 16-bit numbers, one channel, 16000 a second → { "text": "Is Jellyfin running?", "quiet": 0.4 },
 * the words and the seconds since the last one. Without any sound it only wakes up. Nothing keeps what was said.
 */
export const POST = (request: Request) => forOwner(request, async () => {
  const sound = Buffer.from(await request.arrayBuffer());
  if (sound.length > MOST_BYTES) throw new Refusal("That was too long. Say it in parts.", 413);
  // Nobody taught it the names of the owner's apps: with them, "jelly fin" becomes "Jellyfin".
  const names = [getSettings("assistant").name, "Switchyard", ...knownNames().slice(-MOST_NAMES)];
  const heard = await askVoice("hear", Buffer.concat([Buffer.from(`${JSON.stringify(names)}\n`), sound]), request.signal);
  return answer(await heard.json());
});
