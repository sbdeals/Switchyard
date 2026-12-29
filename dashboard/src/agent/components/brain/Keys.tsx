"use client";

import { useState } from "react";
import { KeyRound, Server } from "lucide-react";
import type { BrainId, BrainInfo, BrainOption, ModelOption } from "@/agent/lib/models/types";
import { api } from "@/agent/components/shell/api";
import { button, field, Problem, Sure } from "@/agent/components/shell/panel-ui";
import { cn } from "@/agent/lib/utils";
import { WhatGoesOut } from "./ChatGpt";
import { Options } from "./Options";
import { Know, Outside, Spinner } from "./parts";
import type { Acting } from "./use-brain";
import { wayOf } from "./words";

const PATH = "/api/agent/brain/keys";
const label = "grid gap-1.5 text-[13px] text-[var(--color-fg-muted)]";
const isSetUp = ({ keyHint, url }: BrainOption) => Boolean(keyHint || url);

/** A key for one of the companies, or an address of the owner's own. */
export function Keys({ brain, acting }: { brain: BrainInfo; acting: Acting }) {
  const ways = brain.ways.filter(({ id }) => wayOf(id) === "key");
  const [chosen, setChosen] = useState<BrainId | null>(null);
  const way = ways.find(({ id }) => id === chosen) ?? ways.find(({ id }) => id === brain.active?.id) ?? ways.find(isSetUp) ?? ways[0];
  const own = way.kind === "custom";
  return (
    <div className="grid gap-5">
      <div role="group" aria-label="Whose key" className="flex flex-wrap gap-1.5">
        {ways.map((one) => (
          <button
            key={one.id} type="button" aria-pressed={one === way} onClick={() => setChosen(one.id)}
            className={cn("inline-flex items-center gap-1.5 rounded-full border px-3.5 py-1.5 text-[13.5px] transition-colors", one === way ? "border-[var(--color-brand)] bg-[var(--color-brand)]/10 text-[var(--color-fg)]" : "border-[var(--color-border-strong)] text-[var(--color-fg-muted)] hover:border-[var(--color-border-control)] hover:text-[var(--color-fg)]")}
          >
            {one.name}
            {isSetUp(one) && (one.kind === "custom" ? <Server className="size-3.5 text-[var(--color-brand)]" aria-label="is set up" /> : <KeyRound className="size-3.5 text-[var(--color-brand)]" aria-label="has a key" />)}
          </button>
        ))}
      </div>
      <div className="grid gap-x-10 gap-y-7 @3xl:grid-cols-[minmax(0,1fr)_17rem]">
        <div className="grid min-w-0 content-start gap-4">
          <p className="max-w-xl text-[14.5px] leading-relaxed text-[var(--color-fg-muted)]">{way.line}</p>
          {own ? <OwnServer key={way.url} {...{ way, brain, acting }} /> : <Company key={way.id} {...{ way, brain, acting }} />}
        </div>
        <div className="grid content-start gap-5">
          {own
            ? <Know title="What can’t be seen from here">Whether that server passes your questions on to somebody else. That is why it isn’t called private, and why private mode closes it.</Know>
            : <Know title="What a question costs">Counted for a question of usual length, with everything that your assistant looks up for it. You pay {way.name}, not Switchyard, and you can <a href="#limit" className="underline underline-offset-[3px]">stop at a limit</a>.</Know>}
          <WhatGoesOut to={own ? "your server" : way.name} />
        </div>
      </div>
    </div>
  );
}

interface Props { way: BrainOption; brain: BrainInfo; acting: Acting }

function Company({ way, brain, acting }: Props) {
  const { busy, act, failed } = acting;
  const [key, setKey] = useState("");
  const [again, setAgain] = useState(false);
  const enter = async () => {
    if (await act(`key ${way.id}`, () => api(PATH, { body: { id: way.id, key } }))) { setKey(""); setAgain(false); }
  };
  return (
    <>
      {way.keyHint && <Kept {...{ way, brain, acting }} what={<>Your key <span className="font-mono text-[13px]">{way.keyHint}</span></>} change="Enter another" onChange={() => setAgain(!again)} />}
      {(!way.keyHint || again) && (
        <form className="grid gap-2" onSubmit={(event) => { event.preventDefault(); if (key.trim() && !busy) void enter(); }}>
          <label className={label}>
            Your key for {way.name}
            <span className="flex flex-wrap gap-2">
              <input
                type="password" autoComplete="off" spellCheck={false} data-1p-ignore data-lpignore="true" value={key} disabled={brain.private}
                onChange={(event) => setKey(event.target.value)} className={cn(field, "min-w-0 flex-1 basis-56 font-mono text-[13px] text-[var(--color-fg)]")}
              />
              <button type="submit" disabled={busy !== "" || brain.private || !key.trim()} className={button.strong}>{busy === `key ${way.id}` ? <Spinner>Trying it out</Spinner> : "Use this key"}</button>
            </span>
          </label>
          <p className="text-[13px] text-[var(--color-fg-subtle)]">It is kept locked up on this computer, and only {way.name} ever gets to see it. {way.keyPage && <Outside href={way.keyPage}>Get a key</Outside>}</p>
        </form>
      )}
      <Problem text={failed(`key ${way.id}`) || way.problem || ""} />
      <Options {...{ way, brain, acting }} look={!way.keyHint} />
    </>
  );
}

function OwnServer({ way, brain, acting }: Props) {
  const { busy, act, failed } = acting;
  const [url, setUrl] = useState(way.url ?? "");
  const [key, setKey] = useState("");
  const [again, setAgain] = useState(false);
  const [choice, setChoice] = useState<ModelOption[]>([]);
  const send = (model?: string) => api<{ models?: ModelOption[] }>(PATH, { body: { id: "custom", url, key, model } }).then(({ models }) => { setChoice(models ?? []); if (!models) { setKey(""); setAgain(false); } });
  return (
    <>
      {way.url && <Kept {...{ way, brain, acting }} what={<>Answers at <span className="break-all font-mono text-[13px]">{way.url}</span></>} change="Enter another" onChange={() => setAgain(!again)} />}
      {(!way.url || again) && (
        <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); if (url.trim() && !busy) void act("address", () => send()); }}>
          <label className={label}>
            Its address
            <input value={url} onChange={(event) => { setUrl(event.target.value); setChoice([]); }} disabled={brain.private} inputMode="url" autoComplete="off" spellCheck={false} placeholder="http://192.168.1.20:11434" className={cn(field, "font-mono text-[13px] text-[var(--color-fg)]")} />
          </label>
          <label className={label}>
            Its key, if it wants one
            <input type="password" autoComplete="off" spellCheck={false} data-1p-ignore data-lpignore="true" value={key} disabled={brain.private} onChange={(event) => setKey(event.target.value)} className={cn(field, "font-mono text-[13px] text-[var(--color-fg)]")} />
          </label>
          <div><button type="submit" disabled={busy !== "" || brain.private || !url.trim()} className={choice.length ? button.plain : button.strong}>{busy === "address" ? <Spinner>Trying it out</Spinner> : "Try it"}</button></div>
        </form>
      )}
      <Problem text={failed("address") || (choice.length ? "" : way.problem ?? "")} />
      {choice.length > 0 && <p className="text-[14px]">Several models answer there. Which one should think for you?</p>}
      {(choice.length > 0 || way.url) && <Options {...{ brain, acting }} way={choice.length ? { ...way, models: choice, model: null } : way} onUse={choice.length ? send : undefined} />}
    </>
  );
}

/** What was entered before, and how to get rid of it. Companies show a key only once, so a wrong click would cost a new one. */
function Kept({ way, brain, acting: { busy, act, failed }, what, change, onChange }: Props & { what: React.ReactNode; change: string; onChange: () => void }) {
  const [sure, setSure] = useState(false);
  const answers = brain.active?.id === way.id;
  const forget = async () => { await act(`forget ${way.id}`, () => api(PATH, { method: "DELETE", body: { id: way.id } })); setSure(false); };
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
        <p className="min-w-0 text-[14px]">{what}</p>
        <span className="flex gap-1">
          <button type="button" disabled={busy !== "" || brain.private} onClick={onChange} className={button.quiet}>{change}</button>
          <button type="button" disabled={busy !== ""} onClick={() => setSure(true)} className={button.danger}>Remove it</button>
        </span>
      </div>
      {sure && <Sure question={`${answers ? `${brain.active?.label ?? "It"} answers right now. Without this, nobody answers until you choose another one. ` : ""}${way.kind === "custom" ? "Its address and its key are forgotten." : `Switchyard can’t show you this key again. If you want it back, you need it from ${way.name}.`}`} yes="Remove it" busy={busy !== ""} onYes={() => void forget()} onNo={() => setSure(false)} />}
      <Problem text={failed(`forget ${way.id}`)} />
    </>
  );
}
