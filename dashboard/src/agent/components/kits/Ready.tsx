"use client";

import Link from "next/link";
import { useState } from "react";
import { ArrowUpRight, LoaderCircle, TriangleAlert } from "lucide-react";
import { serviceHref } from "@/agent/lib/deeplink";
import { PARTS, type PartId } from "@/agent/lib/kits/catalogue";
import type { KitAccount, PartView } from "@/agent/lib/kits/types";
import { api } from "@/agent/components/shell/api";
import { button, Problem } from "@/agent/components/shell/panel-ui";
import { cn } from "@/agent/lib/utils";
import { AddFilms, Screens } from "./Films";
import { AddPapers } from "./Papers";
import { Ask, PartIcon, TakeOff, ToCopy } from "./parts";
import { setUp } from "./SetUp";
import { useAct } from "./use-act";

type More = "screens" | "account" | "off";

/** A part that can be used: open it, ask about it, put something in, and below that what one needs now and then. */
export function Ready({ part, busy, assistant, reload }: { part: PartView; busy: boolean; /** Its name. Null: it isn't switched on. */ assistant: string | null; reload: () => Promise<void> }) {
  const { id, where, url, appId, trouble, starting } = part;
  const { name, app, hello } = PARTS[id];
  const ours = where === "here";
  const [more, setMore] = useState<More | null>(null);
  const works = !trouble && !starting;
  const toggle = (which: More, label: string) => (
    <button
      type="button" aria-expanded={more === which} disabled={busy && which === "off"} onClick={() => setMore(more === which ? null : which)}
      className={cn(button.quiet, more === which && "bg-[var(--color-surface-hover)] text-[var(--color-fg)]")}
    >
      {label}
    </button>
  );

  return (
    <article aria-labelledby={`part-${id}`} className="grid grid-cols-1 gap-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-3">
        <PartIcon part={id} lit={works} />
        <div className="min-w-0 flex-1 basis-44">
          <h3 id={`part-${id}`} className="text-[16px] font-medium leading-snug">{name}</h3>
          <p className="break-words text-[13px] text-[var(--color-fg-muted)]">{ours ? app : `${part.called}, the ${app} you have`}{url && <> · {url.replace(/^https?:\/\//, "")}</>}</p>
        </div>
        {assistant && works && <Ask name={assistant} text={hello} />}
        {url && (works || !ours) && <a href={url} target="_blank" rel="noreferrer" className={button.strong}>Open <ArrowUpRight className="size-3.5" aria-hidden="true" /><span className="sr-only"> {app}</span></a>}
      </div>
      {starting && <p role="status" className="flex items-center gap-2 text-[14px] text-[var(--color-fg-muted)]"><LoaderCircle className="size-4 shrink-0 animate-spin" aria-hidden="true" /> {app} is starting.</p>}
      {trouble && <Trouble part={id} text={trouble} busy={busy} ours={ours} reload={reload} />}
      {ours && works && (id === "films" ? <AddFilms part={part} busy={busy} /> : id === "papers" ? <AddPapers /> : (
        <p className="max-w-2xl text-[14px] leading-relaxed text-[var(--color-fg-muted)]">
          Add your lamps and sensors there: Settings, then Devices &amp; services, then Add integration, and choose the brand. Have the address of the lamp or its bridge in your network at hand, such as 192.168.1.50, because new ones don’t show up on their own.
        </p>
      ))}
      <div>
        <div className="-ml-2.5 flex flex-wrap">
          {ours && id === "films" && toggle("screens", "Watch on a television")}
          {ours && toggle("account", "Name and password")}
          {ours && appId && <Link href={serviceHref(appId)} className={button.quiet}>See it among your apps</Link>}
          {toggle("off", ours ? "Take it off" : "Disconnect")}
        </div>
        {more && (
          <div className="mt-2.5 rounded-xl border border-[var(--color-rule)] bg-[var(--color-bg)]/50 p-4">
            {more === "screens" ? <Screens address={part.screens} /> : more === "account" ? <Accounts part={id} /> : ours ? <TakeOff part={id} reload={reload} /> : <Disconnect part={part} reload={reload} />}
          </div>
        )}
      </div>
    </article>
  );
}

function Trouble({ part, text, busy, ours, reload }: { part: PartId; text: string; busy: boolean; ours: boolean; reload: () => Promise<void> }) {
  const { busy: asking, problem, act } = useAct();
  return (
    <div className="grid gap-2.5 rounded-xl border border-[var(--color-danger)]/40 bg-[var(--color-danger-soft)] px-3.5 py-3 text-[14px]">
      <p className="flex items-start gap-2.5 leading-relaxed"><TriangleAlert className="mt-1 size-4 shrink-0 text-[var(--color-danger)]" aria-hidden="true" /> {text}</p>
      {ours && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 pl-6.5">
          <button type="button" disabled={busy || asking} onClick={() => void act(async () => { await setUp([part]); await reload(); })} className={button.plain}>Repair it</button>
          <span className="text-[13px] text-[var(--color-fg-muted)]">It is set up again, with everything that is in it.</span>
        </div>
      )}
      <Problem text={problem} />
    </div>
  );
}

/** The passwords come only when the owner asks for them. */
function Accounts({ part }: { part: PartId }) {
  const { app } = PARTS[part];
  const [accounts, setAccounts] = useState<KitAccount[] | null>(null);
  const { busy, problem, act } = useAct();
  if (!accounts) {
    return (
      <div className="grid gap-3 text-[14px] leading-relaxed">
        <p>Switchyard made an account for you in {app}, with a long password. It is kept safe here, and written down in Activity when somebody looks at it.</p>
        <Problem text={problem} />
        <div><button type="button" disabled={busy} onClick={() => void act(async () => setAccounts((await api<{ accounts: KitAccount[] }>("/api/agent/kits/account", { body: { part } })).accounts))} className={button.plain}>Show name and password</button></div>
      </div>
    );
  }
  return (
    <div className="grid gap-4">
      <ul className="grid gap-4">
        {accounts.map(({ name, password, line }) => (
          <li key={name} className="grid gap-2 text-[13.5px]">
            <p className="text-[var(--color-fg-muted)]">{line}</p>
            <dl className="grid gap-1.5 sm:grid-cols-[5.5rem_minmax(0,1fr)] sm:items-center">
              <dt className="text-[var(--color-fg-muted)]">Name</dt><dd><ToCopy label="the name" value={name} /></dd>
              <dt className="text-[var(--color-fg-muted)]">Password</dt><dd><ToCopy label="the password" value={password} /></dd>
            </dl>
          </li>
        ))}
      </ul>
      <div><button type="button" onClick={() => setAccounts(null)} className={cn(button.quiet, "-ml-2.5")}>Hide them</button></div>
    </div>
  );
}

function Disconnect({ part: { id, called }, reload }: { part: PartView; reload: () => Promise<void> }) {
  const { app } = PARTS[id];
  const { busy, problem, act } = useAct();
  return (
    <div className="grid gap-3 text-[14px] leading-relaxed">
      <p>{called} stays as it is. The key that your assistant uses there stops working.</p>
      <Problem text={problem} />
      <div><button type="button" disabled={busy} onClick={() => void act(async () => { await api("/api/agent/kits/connect", { method: "DELETE", body: { part: id } }); await reload(); })} className={button.plain}>{busy ? "Disconnecting…" : `Disconnect ${app}`}</button></div>
    </div>
  );
}
