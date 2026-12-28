"use client";

import { useState } from "react";
import { KITS, PARTS, type PartId } from "@/agent/lib/kits/catalogue";
import { inGb, roomWords, sizeOf } from "@/agent/lib/kits/room";
import type { KitView, PartView } from "@/agent/lib/kits/types";
import { api } from "@/agent/components/shell/api";
import { button, field, Problem, Switch } from "@/agent/components/shell/panel-ui";
import { bytes } from "@/agent/components/shell/words";
import { cn } from "@/agent/lib/utils";
import { PartIcon, TakeOff } from "./parts";
import { useAct } from "./use-act";

const here = () => ({ language: navigator.language, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });

/** Sets parts up, or goes on with them where they stopped. */
export const setUp = (parts: readonly PartId[]) => api(`/api/agent/kits/${PARTS[parts[0]].kit}`, { body: { parts, ...here() } });

/** What isn't there yet: what it is, what it takes, and one button. */
export function SetUp({ kit: { id, room, parts }, reload }: { kit: KitView; reload: () => Promise<void> }) {
  const missing = parts.filter(({ state }) => state !== "ready");
  const [without, setWithout] = useState<PartId[]>([]);
  const [connecting, setConnecting] = useState<PartId | null>(null);
  const { busy, problem, act } = useAct();
  const chosen = missing.map((part) => part.id).filter((part) => !without.includes(part));
  const half = missing.some((part) => part.state === "half" && chosen.includes(part.id));
  const { disk, memory } = sizeOf(room, chosen);
  const { problem: noRoom, warning } = roomWords(room, chosen);
  const fetched = chosen.filter((part) => room.needs[part]?.disk).flatMap((part) => PARTS[part].images).reduce((sum, { mb }) => sum + mb, 0);

  return (
    <div className="grid gap-5">
      {half && <p className="text-[14px] leading-relaxed">Setting it up stopped halfway. Nothing is lost: it goes on from there.</p>}
      {!room.possible && <p className="max-w-2xl text-[14px] leading-relaxed">{noRoom}</p>}
      <ul className={cn("grid grid-cols-1 gap-3", missing.length > 1 && "md:grid-cols-2")}>
        {missing.map((part) => (
          <li key={part.id} className={cn("flex flex-col rounded-xl border border-[var(--color-border-strong)] p-4 transition-opacity", without.includes(part.id) && "opacity-60")}>
            <Missing
              part={part} possible={room.possible} reload={reload}
              onConnect={PARTS[part.id].theirs && part.state === "none" ? () => setConnecting(connecting === part.id ? null : part.id) : undefined} connecting={connecting === part.id}
              choice={room.possible && missing.length > 1 && (
                <Switch on={!without.includes(part.id)} label={`Set up ${PARTS[part.id].app}`} disabled={busy} onChange={(on) => setWithout(on ? without.filter((one) => one !== part.id) : [...without, part.id])} />
              )}
            />
          </li>
        ))}
      </ul>
      {connecting && missing.some(({ id: part }) => part === connecting) && <Connect key={connecting} part={connecting} onClose={() => setConnecting(null)} />}
      {room.possible && chosen.length > 0 && (
        <div className="grid gap-4 border-t border-[var(--color-rule)] pt-5">
          <dl className="grid gap-x-8 gap-y-3 sm:grid-cols-2">
            <Fit label="Disk space" needs={disk} free={room.free.disk} bad={!!noRoom} />
            <Fit label="Memory" needs={memory} free={room.free.memory} />
          </dl>
          {(noRoom || warning) && <p className={cn("text-[13.5px] leading-relaxed", noRoom ? "text-[var(--color-danger)]" : "text-[var(--color-fg-muted)]")}>{noRoom || warning}</p>}
          <Problem text={problem} />
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5">
            <button type="button" disabled={busy || !!noRoom} onClick={() => void act(async () => { await setUp(chosen); await reload(); })} className={cn(button.strong, "px-5 py-2.5 text-[14px]")}>
              {half ? "Go on" : `Set up ${chosen.length === KITS[id].parts.length ? KITS[id].name : chosen.map((part) => PARTS[part].app).join(" and ")}`}
            </button>
            <p className="min-w-0 flex-1 basis-60 text-[13px] leading-relaxed text-[var(--color-fg-muted)]">
              {fetched ? `It fetches ${bytes(fetched * 1e6)} first, which takes most of the time.` : "Everything it needs has been fetched before."} You can leave this page meanwhile.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

function Missing({ part: { id, state, left }, possible, choice, connecting, onConnect, reload }: {
  part: PartView; possible: boolean; choice: React.ReactNode; connecting: boolean; onConnect?: () => void; reload: () => Promise<void>;
}) {
  const { name, app, line, first } = PARTS[id];
  const [taking, setTaking] = useState(false);
  return (
    <>
      <div className="flex items-start gap-3">
        <PartIcon part={id} />
        <div className="min-w-0 flex-1">
          <h3 className="text-[15px] font-medium leading-snug">{name}</h3>
          <p className="text-[13px] text-[var(--color-fg-muted)]">with {app}</p>
        </div>
        {choice}
      </div>
      <p className="mt-3 text-[14px] leading-relaxed">{line}</p>
      {possible && <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--color-fg-muted)]">{left ? `What an earlier ${app} had in it is still on this computer. It goes on with that.` : first}</p>}
      {(onConnect || state === "half" || left) && (
        <div className={cn("mt-auto flex flex-wrap pt-3", possible && "-mb-1.5 -ml-2.5")}>
          {onConnect && <button type="button" aria-expanded={connecting} onClick={onConnect} className={possible ? button.quiet : button.plain}>{possible ? "I have one already" : `Connect your ${app}`}</button>}
          {(state === "half" || left) && <button type="button" aria-expanded={taking} onClick={() => setTaking(!taking)} className={button.quiet}>{state === "half" ? "Take it off again" : "Delete what is left"}</button>}
        </div>
      )}
      {taking && <div className="mt-3">{state === "half" ? <TakeOff part={id} reload={reload} /> : <DeleteLeft part={id} reload={reload} onClose={() => setTaking(false)} />}</div>}
    </>
  );
}

function DeleteLeft({ part, reload, onClose }: { part: PartId; reload: () => Promise<void>; onClose: () => void }) {
  const { kit, app } = PARTS[part];
  const { busy, problem, act } = useAct();
  return (
    <div className="grid gap-2.5 text-[13.5px] leading-relaxed">
      <p>Everything that was in {app} is gone then, and nobody can bring it back.</p>
      <Problem text={problem} />
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={busy} onClick={() => void act(async () => { await api(`/api/agent/kits/${kit}`, { method: "DELETE", body: { parts: [part], data: true } }); await reload(); })} className={cn(button.plain, "border-[var(--color-danger)]/50 text-[var(--color-danger)] hover:bg-[var(--color-danger-soft)]")}>Delete it for good</button>
        <button type="button" disabled={busy} onClick={onClose} className={button.quiet}>Keep it</button>
      </div>
    </div>
  );
}

/** How much of what is free it takes. */
function Fit({ label, needs, free, bad }: { label: string; needs: number; free: number | null; bad?: boolean }) {
  const share = free === null ? 0 : Math.min(1, needs / Math.max(free, 1));
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3 text-[13px]">
        <dt className="text-[var(--color-fg-muted)]">{label}</dt>
        <dd className="tabular-nums">{needs ? `needs ${inGb(needs)}` : "nothing more"}{free !== null && <span className="text-[var(--color-fg-muted)]">, {inGb(free)} free</span>}</dd>
      </div>
      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-[var(--color-surface-hover)]" aria-hidden="true">
        <div className={cn("h-full rounded-full transition-[width] duration-300", bad ? "bg-[var(--color-danger)]" : "bg-[var(--color-fg-subtle)]")} style={{ width: `${Math.max(share * 100, needs ? 2 : 0)}%` }} />
      </div>
    </div>
  );
}

/** One that runs on another computer already. */
function Connect({ part, onClose }: { part: PartId; onClose: () => void }) {
  const { app, port, theirs } = PARTS[part];
  const [address, setAddress] = useState("");
  const [key, setKey] = useState("");
  const { busy, problem, act } = useAct();
  return (
    <form
      className="grid gap-4 rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-bg)]/50 p-4 sm:p-5"
      onSubmit={(event) => { event.preventDefault(); void act(() => api("/api/agent/kits/connect", { body: { part, address, key } })); }}
    >
      <div>
        <h3 className="text-[15px] font-medium">Connect the {app} you have</h3>
        <p className="mt-0.5 text-[13.5px] leading-relaxed text-[var(--color-fg-muted)]">It stays where it is, and nothing in it changes. Your assistant gets a small account of its own there.</p>
      </div>
      <label className="grid gap-1.5 text-[13.5px]">
        Its address in your network
        <input value={address} onChange={(event) => setAddress(event.target.value)} autoFocus required spellCheck={false} autoComplete="off" inputMode="url" placeholder={`http://192.168.1.50:${port}`} className={cn(field, "font-mono text-[13px]")} />
        <span className="text-[13px] leading-relaxed text-[var(--color-fg-muted)]">{theirs!.address} Take the one with numbers: a name that ends in .local can’t be found from here.</span>
      </label>
      <label className="grid gap-1.5 text-[13.5px]">
        A key that you make there
        <input type="password" value={key} onChange={(event) => setKey(event.target.value)} required spellCheck={false} autoComplete="off" className={cn(field, "font-mono text-[13px]")} />
        <span className="text-[13px] leading-relaxed text-[var(--color-fg-muted)]">{theirs!.key}</span>
      </label>
      <Problem text={problem} />
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy || !address.trim() || !key.trim()} className={button.strong}>{busy ? "Connecting…" : `Connect ${app}`}</button>
        <button type="button" disabled={busy} onClick={onClose} className={button.quiet}>Cancel</button>
      </div>
    </form>
  );
}
