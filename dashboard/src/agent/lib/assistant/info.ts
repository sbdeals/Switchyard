/** What every page shows about the assistant. */
import "server-only";
import { listApprovals } from "../core/approvals";
import { getSettings, type Settings } from "../core/settings";
import { listIncidents } from "../watch/incidents";
import { CODERS } from "./coder-list";
import { getConversation } from "./conversations";
import { getPresence } from "./presence";
import type { AssistantInfo } from "./types";
import { CALLS, cloudVoice } from "../voice/providers";

/**
 * "Private" is said only when it is true: the model is on this computer, and
 * the assistant's own computer has no way out, also not for its helpers.
 */
export function privacyOf(brain: AssistantInfo["brain"], { internet, coders }: Pick<Settings["assistant"], "internet" | "coders">, onlyHere = false): AssistantInfo["privacy"] {
  if (!brain) return { private: false, text: onlyHere ? "Private mode, no model here yet" : "No brain chosen yet" };
  if (!brain.local) return { private: false, text: `Thinks with ${brain.label}` };
  if (internet) return { private: false, text: "Thinks here, may use the internet" };
  if (coders.length > 1) return { private: false, text: "Thinks here, its helpers at their makers’" };
  if (coders.length) return { private: false, text: `Thinks here, ${CODERS[coders[0]].name} at ${CODERS[coders[0]].maker}` };
  return { private: true, text: `Private · nothing leaves ${brain.elsewhere ? "your own computers" : "this computer"}` };
}

export function assistantInfo(brain: AssistantInfo["brain"] = null): AssistantInfo {
  const settings = getSettings("assistant");
  const voice = getSettings("voice");
  const { private: closed, monthlyLimit } = getSettings("brain");
  const provider = cloudVoice(voice.provider) && (closed || monthlyLimit !== null) ? "agent" : voice.provider;
  const privacy = closed ? privacyOf(brain, { ...settings, coders: [] }, true) : privacyOf(brain, settings);
  const { presence, note } = getPresence();
  return {
    on: settings.on,
    isNew: !settings.on && !settings.greeted,
    ...(settings.greeted && { greeting: settings.greeting && getConversation(settings.greeting) ? settings.greeting : null }),
    name: settings.name,
    ownerName: settings.ownerName,
    presence: settings.on ? presence : "off",
    note,
    brain,
    // In private mode the helpers rest, and their door is closed.
    privacy: voice.on && provider !== "agent"
      ? { private: false, text: `Hands-free audio goes to ${CALLS[provider]}. ${brain ? `Messages use ${brain.label}.` : ""}` }
      : privacy,
    care: settings.care,
    waiting: listApprovals("waiting").length,
    wrong: listIncidents({ open: true }).filter(({ mended }) => !mended).length,
    voice: { on: voice.on, speak: voice.speak, provider },
  };
}
