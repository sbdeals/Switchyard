import type { Settings } from "../core/settings";

/** Hearing and speaking, for the settings. GET /api/agent/voice */
export interface VoiceInfo extends Pick<Settings["voice"], "speak" | "voice"> {
  /** "problem": it is switched on and didn't start the last time. */
  state: "off" | "getting" | "on" | "problem";
  /** Speaking needs a processor from about 2013 or later. Hearing works on all. */
  canSpeak: boolean;
}
