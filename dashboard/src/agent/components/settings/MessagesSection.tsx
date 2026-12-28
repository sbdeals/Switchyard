"use client";

import { useState } from "react";
import type { News } from "@/agent/lib/watch-types";
import { api, problemText } from "@/agent/components/shell/api";
import { button, Problem, Waiting } from "@/agent/components/shell/panel-ui";
import { useLoad } from "@/agent/components/shell/use-load";
import { cn } from "@/agent/lib/utils";
import { CopyButton } from "./CopyButton";
import { AtDokploy, More, Row, Section, STEPS } from "./Section";

const PATH = "/api/agent/news";
/** Whoever sets up a channel does it in another window, and comes back. */
const AGAIN_MS = 20_000;

/** Without a channel, what breaks at night is read in the morning. */
export function MessagesSection() {
  const { data, problem } = useLoad<News>(PATH, { every: AGAIN_MS });
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState("");
  const [failed, setFailed] = useState("");
  const send = async () => {
    if (sending) return;
    setSending(true);
    setSent("");
    setFailed("");
    try {
      setSent((await api<{ name: string }>(PATH, { body: {} })).name);
    } catch (error) {
      setFailed(problemText(error));
    }
    setSending(false);
  };
  const ways = data?.names.length ?? 0;
  return (
    <Section title="Messages to you" line="On your phone or in a chat: once when something breaks, and once when it is over.">
      <Problem text={problem} />
      {!data ? !problem && <Waiting lines={2} /> : (
        <>
          {data.off ? <Row title="Switched off" line="SWITCHYARD_ALERTS says so, where Switchyard is started. What breaks stands under Activity." />
            : ways ? (
              <Row
                title={<>Through {inWords(data.names)}</>}
                line={ways > 1 ? "The first one that works gets it." : undefined}
                action={<button type="button" aria-disabled={sending || undefined} onClick={() => void send()} className={button.plain}>{sending ? "Sending" : "Send a test"}</button>}
              >
                {(sent || failed) && (
                  <div role="status" className="text-[13px] text-[var(--color-fg-muted)]">{sent ? `Sent through “${sent}”. Did it arrive?` : <Problem text={failed} />}</div>
                )}
              </Row>
            ) : (
              <Row
                title="Nothing reaches your phone yet"
                line={`What breaks stands under Activity until you look there.${data.others.length ? ` Switchyard can’t use Dokploy’s e-mail, as in ${inWords(data.others)}.` : ""}`}
              />
            )}
          {!data.off && <More title={ways ? "How do I add another one?" : "How do I get them on my phone?"}><OnThePhone page={data.page} /></More>}
        </>
      )}
    </Section>
  );
}

const inWords = (names: readonly string[]): string => names.map((name) => `“${name}”`).join(" or ");

/** Whoever knows its name can read a topic, so it has to be one that nobody guesses. */
export const newTopic = (): string =>
  `switchyard-${Array.from(crypto.getRandomValues(new Uint8Array(10)), (byte) => "abcdefghijkmnpqrstuvwxyz23456789"[byte % 32]).join("")}`;

/** With the one that needs no account. Its own guide: https://docs.ntfy.sh/subscribe/phone/ */
export function OnThePhone({ page }: { page: string }) {
  const [topic] = useState(newTopic);
  const word = "font-mono text-[12.5px] text-[var(--color-fg)] [overflow-wrap:anywhere]";
  return (
    <div className="grid gap-3">
      <ol className={STEPS}>
        <li>
          Put the app “ntfy” on your phone, from Google Play, the App Store or F-Droid. Open it, and subscribe to this topic:{" "}
          <span className="inline-flex max-w-full items-center gap-0.5 align-middle"><code className={word}>{topic}</code><CopyButton text={topic} label="Copy the topic" className={cn(button.quiet, "px-1.5 py-0.5")} /></span>{" "}
          It was made up for you just now. Whoever knows it can read along, so keep it to yourself.
        </li>
        <li><AtDokploy page={page} /></li>
        <li>
          Choose “Add notification”, then “ntfy”. Any name will do. Under “Server URL” type <code className={word}>https://ntfy.sh</code>, and under “Topic” the one from above.
          Leave the switches below off: they are for messages of Dokploy’s own.
        </li>
        <li>Press “Send test”. When your phone shows it, press “Add notification”.</li>
      </ol>
      <p className="text-[13px] leading-relaxed text-[var(--color-fg-muted)]">Telegram, Slack, Discord and the others there work, too. Only “Email” doesn’t yet.</p>
    </div>
  );
}
