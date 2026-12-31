import "server-only";
import { getSettings, changeSettings } from "../core/settings";
import { dropSecret, putSecret, takeSecret } from "../core/vault";
import { Refusal } from "../core/route";
import { transaction } from "../core/db";
import { chosenBrain, keyName } from "../models/brain";
import { whoseKey } from "../models/clouds";
import { CALLS, cloudVoice, isProvider, type CallSettings, type CloudVoice } from "./providers";

const voiceKey = (provider: CloudVoice) => "voice." + provider;

function source(provider: CloudVoice) {
  return takeSecret(voiceKey(provider)) ? "voice" : takeSecret(keyName(provider)) ? "brain" : null;
}

export function callSettings(): CallSettings {
  const brain = getSettings("brain");
  const active = chosenBrain();
  const { on, provider } = getSettings("voice");
  return {
    on, provider, ...(active?.peerId ? { peerId: active.peerId, peerName: active.name } : {}),
    private: brain.private, hasLocal: !!brain.choices.local, limited: brain.monthlyLimit !== null,
    keys: { openai: source("openai"), google: source("google") },
  };
}

/** Native calls are billed outside the text token ledger. Never bypass a spending limit. */
function allowCloud() {
  const brain = getSettings("brain");
  if (brain.private) throw new Refusal("Private mode is on. Choose Switchyard or AmphionLive.", 409);
  if (brain.monthlyLimit !== null) throw new Refusal("The monthly limit can’t cover live audio. Choose Switchyard or AmphionLive.", 409);
}

export function selectCall({ provider, consent, key, forget }: Record<string, unknown>) {
  if (!isProvider(provider)) throw new Refusal("Choose a voice provider.");
  if (forget === true && cloudVoice(provider)) {
    transaction(() => {
      dropSecret(voiceKey(provider));
      if (getSettings("voice").provider === provider) changeSettings("voice", { provider: "agent" });
    });
    return;
  }
  if (provider !== "agent" && consent !== true) throw new Refusal("Confirm where the microphone audio will go.");
  if (key !== undefined && (!cloudVoice(provider) || typeof key !== "string" || !/^[\x21-\x7e]{12,1000}$/.test(key.trim()))) {
    throw new Refusal("Check the API key and try again.");
  }
  if (cloudVoice(provider)) {
    allowCloud();
    const issuer = typeof key === "string" && whoseKey(key.trim());
    if (issuer && issuer !== provider) throw new Refusal("That key belongs to a different provider.");
    if (!key && !source(provider)) throw new Refusal("Add an API key for " + CALLS[provider] + " first.");
  }
  transaction(() => {
    if (typeof key === "string" && cloudVoice(provider)) putSecret(voiceKey(provider), key.trim());
    changeSettings("voice", { provider });
  });
}

/** Recheck the exact provider before sending anything and again before handing out the session. */
export function callKey(provider: CloudVoice): string {
  const voice = getSettings("voice");
  if (!voice.on || voice.provider !== provider) throw new Refusal("Voice settings changed. Start a new call.", 409);
  allowCloud();
  const key = takeSecret(voiceKey(provider)) ?? takeSecret(keyName(provider));
  if (!key) throw new Refusal("Check the API key for " + CALLS[provider] + " in Voice settings.", 409);
  return key;
}
