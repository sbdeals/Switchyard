"use client";

import type { BrainInfo } from "@/agent/lib/models/types";
import { CopyButton } from "@/agent/components/settings/CopyButton";
import { api } from "@/agent/components/shell/api";
import { button, Problem } from "@/agent/components/shell/panel-ui";
import { useMinute } from "@/agent/components/shell/use-minute";
import { Know, Outside, Spinner } from "./parts";
import { Options } from "./Options";
import type { Acting } from "./use-brain";

const PATH = "/api/agent/brain/plan";

/** The owner's ChatGPT plan: signing in with a code, and which model answers. */
export function ChatGpt({ brain, acting }: { brain: BrainInfo; acting: Acting }) {
  const { signIn, private: closed } = brain;
  const { busy, act, failed } = acting;
  const way = brain.ways.find(({ kind }) => kind === "plan")!;
  const start = () => act("sign in", () => api(PATH, { method: "POST" }));
  const stop = () => act("sign out", () => api(PATH, { method: "DELETE" }));
  const inside = signIn.state === "in";
  return (
    <div className="grid gap-x-10 gap-y-7 @3xl:grid-cols-[minmax(0,1fr)_17rem]">
      <div className="grid min-w-0 content-start gap-3">
        <Problem text={failed("sign in") || failed("sign out") || signIn.problem || way.problem || ""} />
        {signIn.state === "waiting" ? <Code {...signIn} busy={busy !== ""} onStop={() => void stop()} /> : inside ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-[14.5px]">You are signed in{signIn.plan && ` with your ${signIn.plan} plan`}.</p>
              <button type="button" disabled={busy !== ""} onClick={() => void stop()} className={button.quiet}>Sign out</button>
            </div>
            <Options {...{ way, brain, acting }} />
          </>
        ) : (
          <div>
            <p className="max-w-lg text-[14.5px] leading-relaxed text-[var(--color-fg-muted)]">You sign in on OpenAI’s own page, with a code from here. Switchyard never sees your password.</p>
            <button type="button" disabled={busy !== "" || closed} onClick={() => void start()} className={`${button.strong} mt-4`}>
              {busy === "sign in" ? <Spinner>Getting a code</Spinner> : signIn.state === "ended" ? "Sign in again" : "Sign in with ChatGPT"}
            </button>
          </div>
        )}
      </div>
      <div className="grid content-start gap-5">
        <Know title="What it uses">The part of Plus, Pro or Business that OpenAI calls Codex. When its limit is used up, you are told until when. If you bought credits, OpenAI may use them from then on.</Know>
        <WhatGoesOut to="OpenAI" />
      </div>
    </div>
  );
}

export const WhatGoesOut = ({ to }: { to: string }) => (
  <Know title={`What ${to} gets to read`}>
    Your questions and the answers, what your assistant remembers, and what it looks up for you: names of your apps, lines from their logs, files that you opened for it. Passwords that you type into a card stay here.
  </Know>
);

function Code({ code, page, until, busy, onStop }: BrainInfo["signIn"] & { busy: boolean; onStop: () => void }) {
  const now = useMinute();
  const minutes = Math.max(1, Math.ceil(((until ?? 0) - now) / 60_000));
  const step = "grid size-6 shrink-0 place-items-center rounded-full bg-[var(--color-ask-inset)] text-[12.5px] font-semibold text-[var(--color-ask-fg)]";
  return (
    <section aria-label="Signing in" className="rounded-2xl border border-[var(--color-ask-border)] bg-[var(--color-ask-bg)] p-4 sm:p-5">
      <ol className="grid gap-4 text-[14.5px]">
        <li className="flex items-start gap-3">
          <span aria-hidden="true" className={step}>1</span>
          <div className="grid justify-items-start gap-2"><p>Open OpenAI’s page and sign in there.</p><Outside strong href={page!}>Open the page</Outside></div>
        </li>
        <li className="flex items-start gap-3">
          <span aria-hidden="true" className={step}>2</span>
          <div>
            <p>Type in this code.</p>
            <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1"><span className="select-all font-mono text-[26px] font-semibold tracking-[0.06em]">{code}</span><CopyButton text={code!} label="Copy the code" className={button.quiet}>Copy</CopyButton></p>
          </div>
        </li>
        <li className="flex items-start gap-3">
          <span aria-hidden="true" className={step}>3</span>
          <p role="status" className="inline-flex flex-wrap items-center gap-2"><Spinner>Come back here. It goes on by itself.</Spinner></p>
        </li>
      </ol>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--color-ask-border)]/50 pt-3 text-[13px] text-[var(--color-ask-fg)]">
        <p className="min-w-0 flex-1 basis-72 leading-relaxed">
          The code works for {minutes === 1 ? "one more minute" : `${minutes} more minutes`}. OpenAI says that it doesn’t allow codes? Switch on “device code login” in ChatGPT’s settings under Security, then get a new one.
        </p>
        <button type="button" disabled={busy} onClick={onStop} className={button.quiet}>Cancel</button>
      </div>
    </section>
  );
}
