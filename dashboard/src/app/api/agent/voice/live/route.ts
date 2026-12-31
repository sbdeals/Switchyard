import { answer, bodyOf, forOwner, Refusal } from "@/agent/lib/core/route";
import { callKey, callSettings, selectCall } from "@/agent/lib/voice/calls";
import { geminiLive } from "@/agent/lib/voice/gemini-live";
import { openaiLive } from "@/agent/lib/voice/openai-live";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = (request: Request) => forOwner(request, () => answer(callSettings()));

export const PATCH = (request: Request) => forOwner(request, async () => {
  selectCall(await bodyOf(request, 2048));
  return answer(callSettings());
});

export const POST = (request: Request) => forOwner(request, async () => {
  const { provider, sdp } = await bodyOf(request, 96 * 1024);
  if (provider !== "google" && provider !== "openai") throw new Refusal("Choose a live voice provider.");
  if (provider === "openai" && typeof sdp !== "string") throw new Refusal("Missing audio offer.");
  const key = callKey(provider);
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(20_000)]);
  const session = provider === "google"
    ? await geminiLive(key, signal)
    : await openaiLive(key, sdp as string, signal);
  if (signal.aborted || callKey(provider) !== key) throw new Refusal("This call expired. Start another one.", 409);
  return answer(session);
});
