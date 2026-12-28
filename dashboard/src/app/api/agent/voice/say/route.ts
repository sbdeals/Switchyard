import { bodyOf, forOwner, Refusal } from "@/agent/lib/core/route";
import { getSettings } from "@/agent/lib/core/settings";
import { askVoice } from "@/agent/lib/voice/box";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const LONGEST = 2_000;

/** POST { "text": "Hello." } → the sound while it is made: 16-bit numbers, one channel, 24000 a second. */
export const POST = (request: Request) => forOwner(request, async () => {
  const { text } = await bodyOf(request);
  if (typeof text !== "string" || !/[\p{L}\p{N}]/u.test(text)) throw new Refusal("There is nothing to say.");
  // When the owner interrupts, the page closes the request, and with it this one ends as well.
  const sound = await askVoice("say", JSON.stringify({ text: text.slice(0, LONGEST), voice: getSettings("voice").voice }), request.signal);
  return new Response(sound.body, { headers: { "Content-Type": "audio/pcm;rate=24000", "Cache-Control": "no-store", "X-Accel-Buffering": "no" } });
});
