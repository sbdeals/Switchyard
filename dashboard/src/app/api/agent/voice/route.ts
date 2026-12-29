import { recordActivity } from "@/agent/lib/core/activity";
import { jobEnd, runningJob } from "@/agent/lib/core/jobs";
import { answer, bodyOf, forOwner, nameOfOwner, Refusal } from "@/agent/lib/core/route";
import { changeSettings, type Settings } from "@/agent/lib/core/settings";
import { canSpeak, switchVoiceOff, switchVoiceOn, voiceInfo } from "@/agent/lib/voice/box";
import { isVoice } from "@/agent/lib/voice/voices";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SPEAKS: readonly unknown[] = ["always", "spoken", "never"] satisfies Settings["voice"]["speak"][];

export const GET = (request: Request) => forOwner(request, () => answer(voiceInfo()));

/** POST { "on"?: true, "speak"?: "spoken", "voice"?: "Harper" }. Getting it is a job: its progress comes as live events. */
export const POST = (request: Request) => forOwner(request, async (owner) => {
  const { on, speak, voice } = await bodyOf(request);
  if (speak !== undefined && !SPEAKS.includes(speak)) throw new Refusal("It reads all answers out loud, only those to what you said, or none.");
  if (speak !== undefined && speak !== "never" && !canSpeak()) throw new Refusal("The processor of this computer is too old to speak.");
  if (voice !== undefined && !isVoice(voice)) throw new Refusal("There is no voice with this name.");
  if (speak !== undefined || voice !== undefined) {
    changeSettings("voice", { ...(speak === undefined ? {} : { speak: speak as Settings["voice"]["speak"] }), ...(voice === undefined ? {} : { voice }) });
  }
  if (typeof on === "boolean") {
    const line = { actor: { kind: "owner", name: nameOfOwner(owner) }, action: "voice.switch", title: `Switched voice ${on ? "on" : "off"}` } as const;
    if (!on) {
      await switchVoiceOff();
      recordActivity({ ...line, result: "done" });
    } else if (!runningJob("voice")) {
      // It has to be fetched first, and that can fail.
      void jobEnd(switchVoiceOn().id).then((end) => {
        if (end?.state === "done") recordActivity({ ...line, result: "done" });
        else if (end?.state === "stopped") recordActivity({ ...line, title: "Stopped voice setup", result: "done" });
        else recordActivity({ ...line, title: "Couldn't switch voice on", result: "failed", error: end?.error ?? "It was stopped before it was ready." });
      });
    }
  }
  return answer(voiceInfo());
});
