"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { Mic, Volume2, VolumeX } from "lucide-react";
import { api, problemText } from "@/agent/components/shell/api";
import { useAssistant } from "@/agent/components/shell/assistant";
import { JobLine, useJobs } from "@/agent/components/shell/jobs";
import { button, Problem, Switch, Waiting } from "@/agent/components/shell/panel-ui";
import { useLoad } from "@/agent/components/shell/use-load";
import { microphoneProblem } from "@/agent/components/talk/ear";
import { SILENT, Voice } from "@/agent/components/talk/voice";
import type { VoiceInfo } from "@/agent/lib/voice/types";
import { VOICES } from "@/agent/lib/voice/voices";
import { Choice, More, Row, Section } from "./Section";
import { CallSettingsRow } from "./CallSettingsRow";

const PATH = "/api/agent/voice";
const SPEAKS: readonly { value: VoiceInfo["speak"]; title: string; line: string }[] = [
  { value: "spoken", title: "When you talked to it", line: "You talk, it talks. You type, it writes." },
  { value: "always", title: "Always", line: "Also when you typed, as long as you look at the conversation." },
  { value: "never", title: "Never", line: "You can talk, it writes." },
];
const SOUNDS = VOICES.map(({ name, from, sounds }) => ({ value: name, title: name, line: `${from}, ${sounds}` }));

export function VoiceSection() {
  const { info } = useAssistant();
  const { data, problem, setData, load } = useLoad<VoiceInfo>(PATH, {
    again: (event) => (event.type === "settings" && event.area === "voice") || (event.type === "job" && event.job.kind === "voice" && event.job.state !== "running"),
  });
  const [job] = useJobs("voice");
  const [failed, setFailed] = useState("");
  const name = info?.name ?? "your assistant";

  const change = async (wanted: { on?: boolean; speak?: VoiceInfo["speak"]; voice?: string }): Promise<void> => {
    setFailed("");
    try {
      setData(await api<VoiceInfo>(PATH, { body: wanted }));
    } catch (error) {
      setFailed(problemText(error));
      void load();
    }
  };

  const isOn = data?.state === "on" || data?.state === "problem";
  return (
    <Section title="Voice" line="The microphone button uses local dictation. Hands-free calls use the provider you choose.">
      <Problem text={failed || problem} />
      {!data ? !problem && <Waiting lines={2} /> : (
        <Row
          title={`Talk to ${name}`}
          line={isOn ? "Hold the space bar to dictate in English, or start a call in Talk."
            : "English dictation and read-aloud work offline after a 250 MB download."}
          action={<Switch on={data.state !== "off"} label={`Talk to ${name}`} onChange={(on) => void change({ on })} />}
        >
          {data.state === "getting" || (data.state === "off" && job?.state === "failed") ? <JobLine job={job} />
            : data.state === "problem" ? (
              <div className="grid justify-items-start gap-2.5">
                <Problem text="Voice didn't start the last time." />
                <button type="button" className={button.plain} onClick={() => void change({ on: true })}>Start it again</button>
              </div>
            ) : null}
        </Row>
      )}
      <CallSettingsRow />
      {data && isOn && <More title="Local dictation and read-aloud settings">
        <div className="grid gap-3"><Chosen data={data} name={name} onChange={change} /></div>
      </More>}
    </Section>
  );
}

/** What there is to choose and to try once it is switched on. */
function Chosen({ data, name, onChange }: { data: VoiceInfo; name: string; onChange: (wanted: { speak?: VoiceInfo["speak"]; voice?: string }) => Promise<void> }) {
  const [voice] = useState(() => {
    let count = 0;
    const made: Voice = new Voice({
      name: () => "",
      // What it says back is the answer to it, as in a conversation.
      heard: async (text) => { made.follow(`try-${++count}`, `You said: ${text}`, { steps: 0, finished: true, speak: "spoken" }); return true; },
      stop: () => {},
    });
    return made;
  });
  useEffect(() => () => voice.stop(), [voice]);
  const { state, heard, said, asks, hint, problem } = useSyncExternalStore(voice.subscribe, voice.look, () => SILENT);
  const talking = state === "opening" || state === "listening" || state === "understanding";
  const listen = () => voice.say(`Hello, I'm ${name}. This is how I sound when I read an answer to you.`);
  const microphone = microphoneProblem();
  return (
    <>
      <Row
        title="Try local dictation"
        line={microphone ?? "Say something. It writes down what it heard, and says it back to you."}
        action={!microphone && (
          <button type="button" className={talking ? button.strong : button.plain} onClick={() => { voice.press(); voice.release(); }}>
            <Mic className="size-4" aria-hidden="true" />{talking ? "Done" : "Say something"}
          </button>
        )}
      >
        {(talking || said || hint || problem) && (
          <div className="grid gap-2 text-[14px]">
            {(talking || said) && <p role="status" className={heard || said ? undefined : "text-[var(--color-fg-muted)]"}>{heard ? `“${heard}”` : said ? `“${said}”` : asks ? "Your browser asks whether it may use the microphone." : state === "listening" ? "Listening…" : "One moment…"}</p>}
            {hint && <p role="status" className="text-[var(--color-fg-muted)]">{hint}</p>}
            <Problem text={problem} />
          </div>
        )}
      </Row>
      {data.canSpeak ? (
        <>
          <Row title="When it reads its answers out loud">
            <Choice label="When it reads its answers out loud" name="speak" value={data.speak} options={SPEAKS} onChange={(speak) => void onChange({ speak })} />
          </Row>
          <Row
            title="How it sounds"
            action={state === "speaking"
              ? <button type="button" className={button.quiet} onClick={() => voice.stop()}><VolumeX className="size-4" aria-hidden="true" />Be quiet</button>
              : <button type="button" className={button.quiet} onClick={listen}><Volume2 className="size-4" aria-hidden="true" />Listen</button>}
          >
            <Choice label="How it sounds" name="voice" value={data.voice} options={SOUNDS} className="grid-cols-2 xl:grid-cols-3" onChange={(sound) => void onChange({ voice: sound }).then(listen)} />
          </Row>
        </>
      ) : (
        <Row title="It can't read its answers out loud here" line="That needs a processor from about 2013 or later. It understands you all the same." />
      )}
    </>
  );
}
