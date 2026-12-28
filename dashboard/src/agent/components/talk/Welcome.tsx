"use client";

import { useEffect, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { ArrowLeft, ArrowRight, Eye, KeyRound, NotebookPen, Sparkles } from "lucide-react";
import { BrainPicker } from "@/agent/components/brain/BrainPicker";
import { Mark } from "@/agent/components/shell/Mark";
import { api, problemText } from "@/agent/components/shell/api";
import { useAssistant } from "@/agent/components/shell/assistant";
import { useLive } from "@/agent/components/shell/live";
import { useAgain } from "@/agent/components/shell/use-load";
import { button, field, Problem } from "@/agent/components/shell/panel-ui";
import type { AssistantInfo } from "@/agent/lib/assistant/types";
import { awaySince, subscribeReach } from "@/agent/lib/reach";
import { cn } from "@/agent/lib/utils";
import { Plan } from "./Plan";

type Step = "name" | "brain" | "wake";
const STEPS: readonly Step[] = ["name", "brain", "wake"];
const NAMES = ["Friday", "Robin", "Juno", "Ada"];
const big = cn(button.strong, "rounded-xl px-5 py-3 text-[15px]");

type OpenChat = (conversationId: string | null) => void;

/** A lost response can mean the assistant is already starting. Retry reads, never the owner's action. */
export function useWelcome(onAwake: OpenChat) {
  const { info, reload, saved } = useAssistant();
  const [step, setStep] = useState<Step>("name");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const waking = info?.on ?? false;
  const greeting = info?.greeting;
  useEffect(() => {
    if (greeting !== undefined) onAwake(greeting);
  }, [greeting, onAwake]);
  // A greeting is sent once. The connection may first open (or reopen) after it.
  useEffect(() => subscribeReach(() => { if (awaySince() === null) void reload(); }), [reload]);
  useLive((event) => {
    if (event.type === "message" && event.message.role === "assistant") void reload();
  }, undefined, () => void reload());
  useAgain(waking || (step === "wake" && Boolean(problem)), reload);

  const save = async (body: Record<string, unknown>, next?: Step) => {
    setProblem("");
    setBusy(true);
    try {
      const nextInfo = await api<AssistantInfo>("/api/agent/assistant", { body, signal: AbortSignal.timeout(15_000) });
      if (!nextInfo) throw new Error("Switchyard didn't confirm that change.");
      saved(nextInfo);
      if (next) setStep(next);
    } catch (error) {
      setProblem(problemText(error));
      if (body.on) void reload();
    } finally {
      setBusy(false);
    }
  };
  const wake = () => save({ on: true, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  return { info, reload, step, setStep, problem: waking ? "" : problem, busy, waking, save, wake };
}

/** The first start: a name, a brain, and it wakes up. */
export function Welcome({ apps, onAwake }: { apps: number; onAwake: OpenChat }) {
  const { info, reload, step, setStep, problem, busy, waking, save, wake } = useWelcome(onAwake);
  const [name, setName] = useState(info?.name ?? NAMES[0]);
  const [ownerName, setOwnerName] = useState(info?.ownerName ?? "");
  const brain = info?.brain ?? null;
  const clean = name.trim();
  const now = waking ? "wake" : step;
  const back = STEPS[STEPS.indexOf(now) - 1];

  return (
    <main className="grid min-h-[calc(100dvh-4rem)] min-w-0 lg:h-dvh lg:grid-cols-[minmax(0,1.08fr)_minmax(0,1fr)]">
      <section aria-label="Set up your assistant" className="flex min-h-0 flex-col overflow-y-auto px-5 pb-12 pt-6 sm:px-10">
        <div className="flex h-9 w-full max-w-[38rem] items-center justify-between lg:mx-auto">
          {back && !waking ? (
            <button type="button" onClick={() => setStep(back)} className={cn(button.quiet, "-ml-2.5")}><ArrowLeft className="size-4" aria-hidden="true" /> Back</button>
          ) : <Mark className="size-8 lg:hidden" />}
          <ol aria-label="Steps" className="flex gap-1.5">
            {STEPS.map((one, i) => (
              <li key={one} aria-current={one === now ? "step" : undefined} className={cn("h-1 rounded-full transition-all duration-500", one === now ? "w-9 bg-[var(--color-brand)]" : i < STEPS.indexOf(now) ? "w-5 bg-[var(--color-brand)]/50" : "w-5 bg-[var(--color-border-strong)]")}>
                <span className="sr-only">Step {i + 1} of {STEPS.length}</span>
              </li>
            ))}
          </ol>
        </div>
        <div className="my-auto w-full max-w-[38rem] py-8 lg:mx-auto">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div key={now} initial={{ opacity: 0, y: 14 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -10 }} transition={{ duration: 0.22, ease: "easeOut" }}>
              {now === "name" && (
                <form onSubmit={(event) => { event.preventDefault(); if (clean) void save({ name: clean, ownerName: ownerName.trim() }, "brain"); }}>
                  <h1 className="display text-[clamp(2.4rem,5vw,3.7rem)]">This computer gets<br />an assistant.</h1>
                  <p className="mt-5 max-w-[31rem] text-[16.5px] leading-relaxed text-[var(--color-fg-muted)]">
                    You tell it what you need. It puts things online, looks after them, and says so when something breaks. It lives here, with you.
                  </p>
                  <label htmlFor="assistant-name" className="mt-10 block text-[14px] text-[var(--color-fg-muted)]">What should it be called?</label>
                  <input
                    id="assistant-name"
                    autoFocus
                    required
                    maxLength={24}
                    autoComplete="off"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    onFocus={(event) => event.target.select()}
                    className="display mt-1.5 w-full border-b-2 border-[var(--color-border-control)] bg-transparent pb-1.5 text-[2.6rem] outline-none transition-colors focus:border-[var(--color-brand)]"
                  />
                  <div className="mt-3 flex flex-wrap gap-2" aria-label="Some names">
                    {NAMES.map((one) => (
                      <button key={one} type="button" aria-pressed={clean === one} onClick={() => setName(one)} className={cn("rounded-full border px-3 py-1 text-[13px] transition-colors", clean === one ? "border-[var(--color-brand)] text-[var(--color-brand)]" : "border-[var(--color-border-strong)] text-[var(--color-fg-muted)] hover:text-[var(--color-fg)]")}>{one}</button>
                    ))}
                  </div>
                  <label className="mt-8 block max-w-xs text-[14px] text-[var(--color-fg-muted)]">
                    And what should it call you?
                    <input value={ownerName} maxLength={40} autoComplete="given-name" placeholder="Your first name" onChange={(event) => setOwnerName(event.target.value)} className={cn(field, "mt-1.5 py-2.5 text-[15px] text-[var(--color-fg)]")} />
                  </label>
                  <Problem text={problem} />
                  <button type="submit" disabled={busy || !clean} className={cn(big, "mt-9")}>Next: its brain <ArrowRight className="size-4" aria-hidden="true" /></button>
                </form>
              )}
              {now === "brain" && (
                <div>
                  <h1 className="display text-[clamp(2.1rem,4.2vw,3.1rem)]">What should {clean} think with?</h1>
                  <p className="mt-4 max-w-[32rem] text-[16px] leading-relaxed text-[var(--color-fg-muted)]">
                    Choose a model on this computer, a subscription or an API key. You can switch later. Memory is optional.
                  </p>
                  <div className="mt-8"><BrainPicker onReady={() => void reload()} /></div>
                  <div className="mt-8 flex flex-wrap items-center gap-4">
                    <button type="button" disabled={!brain} onClick={() => setStep("wake")} className={big}>Next <ArrowRight className="size-4" aria-hidden="true" /></button>
                    {brain && <p className="text-[14px] text-[var(--color-fg-muted)]">{brain.label} is ready.</p>}
                  </div>
                </div>
              )}
              {now === "wake" && (
                <div>
                  <h1 className="display text-[clamp(2.4rem,5vw,3.7rem)]">{waking ? `${clean} is waking up.` : `Wake ${clean} up.`}</h1>
                  <ul className="mt-8 grid gap-5 text-[15.5px]">
                    <Rule icon={Eye} title="It shows you first." line="Before it deletes something or opens something to the internet, you see exactly what will happen, and say yes or no." />
                    <Rule icon={KeyRound} title="It doesn't get your passwords." line={`You type them into a card, and they go straight to the app that needs them. Where an app prints one, ${clean} reads ***.`} />
                    <Rule icon={NotebookPen} title="Follow along in Activity." line={`See what ${clean} did, when, and how it ended.`} />
                  </ul>
                  {!waking && <p className="mt-6 text-sm text-fg-muted">Waking up starts monitoring, nightly backups and project network isolation. You can change these in <a href="/agent/settings" className="underline">Settings</a>.</p>}
                  <div className="mt-6"><Problem text={problem || (waking && info?.presence === "problem" ? info.note : "")} /></div>
                  {waking ? <Waking note={info?.presence === "problem" ? "Trying again" : info?.note || "One moment"} /> : (
                    <>
                      <button type="button" disabled={busy || !brain} onClick={() => void wake()} className={big}><Sparkles className="size-4" aria-hidden="true" /> {busy ? "Starting…" : `Wake ${clean} up`}</button>
                      <p className="mt-3 text-[13.5px] text-[var(--color-fg-subtle)]">The first time, this downloads 1.4 GB. That can take a few minutes.</p>
                    </>
                  )}
                </div>
              )}
            </motion.div>
          </AnimatePresence>
        </div>
      </section>
      <aside aria-label="What is being set up" className="hidden min-h-0 min-w-0 items-center justify-center border-l border-[var(--color-rule)] bg-[var(--color-yard)] p-8 [background-image:radial-gradient(circle_at_1px_1px,var(--color-canvas-dots)_1px,transparent_1.2px)] [background-size:22px_22px] lg:flex">
        <Plan name={clean} brain={brain} apps={apps} waking={waking} />
      </aside>
    </main>
  );
}

function Rule({ icon: Icon, title, line }: { icon: typeof Eye; title: string; line: string }) {
  return (
    <li className="flex gap-4">
      <span className="grid size-10 shrink-0 place-items-center rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-surface)] text-[var(--color-brand)]"><Icon className="size-[18px]" aria-hidden="true" /></span>
      <span><strong className="font-semibold">{title}</strong><br /><span className="text-[var(--color-fg-muted)]">{line}</span></span>
    </li>
  );
}

/** "Getting its own computer: 43%" as words and as a bar. */
function Waking({ note }: { note: string }) {
  const percent = /(\d+)\s?%/.exec(note)?.[1];
  return (
    <div className="max-w-md">
      <p role="status" className="text-[15px]">{note}</p>
      <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-[var(--color-surface-hover)]" aria-hidden="true">
        <div className={cn("h-full rounded-full bg-[var(--color-brand)]", percent ? "transition-[width] duration-700" : "w-1/3 animate-pulse")} style={percent ? { width: `${Math.max(3, Number(percent))}%` } : undefined} />
      </div>
      <p className="mt-3 text-[13.5px] text-[var(--color-fg-subtle)]">You can leave this page. It goes on.</p>
    </div>
  );
}
