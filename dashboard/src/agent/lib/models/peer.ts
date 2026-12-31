/** A pairing is a revocable capability. Resolve it again before every request. */
import "server-only";
import { Refusal } from "../core/route";
import { getSettings } from "../core/settings";
import { peerUpstream } from "@/agent/lib/peers";

export async function pairedModel(id: string, expected?: string) {
  const checkPrivacy = () => {
    const brain = getSettings("brain");
    if (brain.private && !(brain.privatePeer === id && brain.id === "peer" && brain.choices.peer?.peerId === id)) {
      throw new Refusal("Private mode is on. This computer is not allowed.", 409);
    }
  };
  checkPrivacy();
  const { url, headers, model, name } = await peerUpstream(id);
  checkPrivacy();
  if (!model) throw new Refusal("This computer isn't sharing a model.", 409);
  if (expected && model !== expected) throw new Refusal("The paired computer changed models. Choose it again under Settings.", 409);
  return { url, headers, model, name };
}
