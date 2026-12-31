/** Only the hands-free button starts a live call. Dictation and read-aloud stay local. */
export const CALLS = {
  agent: "Switchyard",
  amphion: "AmphionLive",
  openai: "GPT-Live",
  google: "Gemini Live",
} as const;

export type CallProvider = keyof typeof CALLS;
export type LiveProvider = Exclude<CallProvider, "agent">;
export type CloudVoice = "openai" | "google";

export function isProvider(value: unknown): value is CallProvider {
  return typeof value === "string" && Object.hasOwn(CALLS, value);
}

export function cloudVoice(value: CallProvider): value is CloudVoice {
  return value === "openai" || value === "google";
}

export interface CallSettings {
  on: boolean;
  provider: CallProvider;
  private: boolean;
  hasLocal: boolean;
  peerId?: string;
  peerName?: string;
  limited: boolean;
  keys: Record<CloudVoice, "voice" | "brain" | null>;
}
