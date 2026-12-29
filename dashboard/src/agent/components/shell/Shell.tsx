"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useId, useRef, useState, useTransition } from "react";
import { Activity, ArrowLeft, Boxes, BrainCircuit, Ellipsis, LogOut, MessageCircle, Package, Settings, UserRound } from "lucide-react";
import type { AssistantInfo } from "@/agent/lib/assistant/types";
import { logoutAction } from "@/agent/lib/client-actions";
import { cn } from "@/agent/lib/utils";
import { ThemeToggle } from "@/components/ThemeToggle";
import { AssistantProvider, useAssistant } from "./assistant";
import { DraftProvider } from "./draft";
import { LiveProvider } from "./live";
import { Mark } from "./Mark";
import { Unheard } from "./Unheard";

const PLACES = [
  { href: "/agent", label: "Talk", icon: MessageCircle, owner: true },
  { href: "/agent/apps", label: "Apps", icon: Boxes, owner: false },
  { href: "/agent/activity", label: "Activity", icon: Activity, owner: true },
  { href: "/agent/brain", label: "Brain", icon: BrainCircuit, owner: true },
  { href: "/agent/kits", label: "Kits", icon: Package, owner: true },
] as const;
const SETTINGS = { href: "/agent/settings", label: "Settings", icon: Settings } as const;

export interface Person { email: string; owner: boolean }

/** The frame around every page: where you can go, and whether something waits for you. */
export function Shell({ person, assistant, children }: {
  person: Person | null; assistant: AssistantInfo | null; children: React.ReactNode;
}) {
  return (
    <LiveProvider enabled={person?.owner ?? false}>
      <AssistantProvider initial={assistant}>
        <a href="#content" className="sr-only z-[80] rounded-lg bg-[var(--color-brand-strong)] px-4 py-2 text-sm text-white focus:not-sr-only focus:fixed focus:left-3 focus:top-3">
          Skip to the page
        </a>
        <div className="flex min-h-dvh max-lg:flex-col-reverse">
          <Places person={person} />
          <div id="content" className="relative min-w-0 flex-1 max-lg:pb-[calc(4rem+env(safe-area-inset-bottom))]"><DraftProvider>{children}</DraftProvider></div>
        </div>
        <Unheard />
      </AssistantProvider>
    </LiveProvider>
  );
}

function Places({ person }: { person: Person | null }) {
  const pathname = usePathname();
  const { info } = useAssistant();
  const places = PLACES.filter((place) => !place.owner || person?.owner);
  const home = person?.owner ? "/agent" : "/agent/apps";
  const here = (href: string) => pathname === href || (href !== "/agent" && pathname.startsWith(`${href}/`));
  return (
    <nav
      aria-label="Switchyard"
      className="z-40 flex shrink-0 border-[var(--color-rule)] bg-[var(--color-rail)] max-lg:fixed max-lg:inset-x-0 max-lg:bottom-0 max-lg:h-[calc(4rem+env(safe-area-inset-bottom))] max-lg:justify-around max-lg:border-t max-lg:pb-[env(safe-area-inset-bottom)] lg:sticky lg:top-0 lg:h-dvh lg:w-[76px] lg:flex-col lg:items-center lg:gap-1 lg:border-r lg:py-3.5"
    >
      <Link
        href={person ? home : "/?workspace=1"}
        aria-label={person ? "Switchyard home" : undefined}
        title={person ? "Switchyard home" : "Back to workspace"}
        className="mb-1 grid min-h-11 w-[68px] place-items-center rounded-xl text-[11px] text-[var(--color-fg)] hover:bg-[var(--color-surface-hover)] max-lg:hidden"
      >
        <Mark className="size-8" />
        {!person && "Workspace"}
      </Link>
      {places.map((place) => (
        <Place key={place.href} {...place} active={here(place.href)} {...(place.href === "/agent/activity" && info ? { waiting: info.waiting, wrong: info.wrong } : {})} />
      ))}
      <div className="flex-1 max-lg:hidden" />
      {person && <div className="max-lg:hidden"><Place {...SETTINGS} active={here(SETTINGS.href)} /></div>}
      <Account person={person} settingsActive={here(SETTINGS.href)} />
    </nav>
  );
}

function Place({ href, label, icon: Icon, active, waiting = 0, wrong = 0 }: {
  href: string; label: string; icon: typeof Boxes; active: boolean; waiting?: number; wrong?: number;
}) {
  const number = waiting + wrong;
  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      className={cn(
        "group relative grid w-[60px] justify-items-center gap-1 rounded-xl px-1 pb-1.5 pt-2 text-[11px] leading-tight transition-colors max-lg:content-center",
        active
          ? "text-[var(--color-fg)] lg:bg-[var(--color-surface-hover)]"
          : "text-[var(--color-fg-subtle)] hover:text-[var(--color-fg)]",
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "absolute rounded-full bg-[var(--color-brand)] transition-opacity max-lg:inset-x-4 max-lg:top-0 max-lg:h-[3px] lg:inset-y-3 lg:-left-2 lg:w-[3px]",
          active ? "opacity-100" : "opacity-0",
        )}
      />
      <Icon className="size-[19px]" strokeWidth={1.75} aria-hidden="true" />
      {label}
      {number > 0 && (
        <span
          className={cn(
            "absolute left-[34px] top-1 grid h-4 min-w-4 place-items-center rounded-full px-1 text-[10px] font-bold",
            wrong ? "bg-[var(--color-danger)] text-[var(--color-bg)]" : "bg-[var(--color-warn-solid)] text-[var(--color-on-warn)]",
          )}
        >
          <span aria-hidden="true">{number > 99 ? "99+" : number}</span>
          <span className="sr-only">{[waiting && `${waiting} waiting for your OK`, wrong && `${wrong} wrong`].filter(Boolean).join(", ")}</span>
        </span>
      )}
    </Link>
  );
}

function Account({ person, settingsActive }: { person: Person | null; settingsActive: boolean }) {
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  return (
    <div ref={box} className="relative">
      <button
        ref={button}
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((value) => !value)}
        className={cn(
          "grid w-[60px] justify-items-center gap-1 rounded-xl px-1 pb-1.5 pt-2 text-[11px] leading-tight text-[var(--color-fg-subtle)] transition-colors hover:text-[var(--color-fg)] max-lg:h-16 max-lg:content-center",
          (open || settingsActive) && "max-lg:text-[var(--color-fg)]",
        )}
      >
        <Ellipsis className="size-[19px] lg:hidden" strokeWidth={1.75} aria-hidden="true" />
        <UserRound className="size-[19px] max-lg:hidden" strokeWidth={1.75} aria-hidden="true" />
        <span className="lg:hidden">More</span>
        <span className="max-lg:hidden">You</span>
      </button>
      <div
          id={id}
          hidden={!open}
          className="absolute z-50 w-64 rounded-2xl border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] p-2 shadow-[0_24px_60px_-20px_var(--color-shadow)] max-lg:bottom-16 max-lg:right-0 lg:bottom-0 lg:left-[68px]"
        >
          {person && (
            <p className="truncate px-2.5 pb-2 pt-1.5 text-xs text-[var(--color-fg-muted)]">
              Signed in as <span className="text-[var(--color-fg)]">{person.email}</span>
            </p>
          )}
          {person ? (
            <Link href={SETTINGS.href} onClick={() => setOpen(false)} className="flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm hover:bg-[var(--color-surface-hover)] lg:hidden">
              <Settings className="size-4" aria-hidden="true" /> Settings
            </Link>
          ) : (
            <Link href="/?workspace=1" onClick={() => setOpen(false)} className="flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm hover:bg-[var(--color-surface-hover)] lg:hidden">
              <ArrowLeft className="size-4" aria-hidden="true" /> Back to workspace
            </Link>
          )}
          <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-sm">Look <ThemeToggle /></div>
          <button
            type="button"
            disabled={pending}
            onClick={() => startTransition(async () => { await logoutAction(); })}
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm hover:bg-[var(--color-surface-hover)] disabled:opacity-60"
          >
            <LogOut className="size-4" aria-hidden="true" /> Sign out
          </button>
      </div>
    </div>
  );
}
