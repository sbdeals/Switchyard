"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ArrowDown, ArrowRight, Boxes, Brain, CalendarClock, Laptop, Lock, MessagesSquare, SquarePen, Cloud, X } from "lucide-react";
import { conversationHref } from "@/agent/lib/deeplink";
import type { AssistantInfo } from "@/agent/lib/assistant/types";
import type { Approval, Presence } from "@/agent/lib/core/types";
import type { Yard as YardData } from "@/agent/lib/watch-types";
import type { WorkspaceData } from "@/agent/lib/workspace-polling";
import { useAssistant } from "@/agent/components/shell/assistant";
import { useDraft } from "@/agent/components/shell/draft";
import { JobLine, useJobs } from "@/agent/components/shell/jobs";
import { useLive } from "@/agent/components/shell/live";
import { useWorkspacePolling } from "@/agent/components/use-workspace-polling";
import { refreshWorkspace } from "@/agent/lib/workspace-refresh";
import { useDialogFocus } from "@/agent/components/use-focus-trap";
import { appUrl } from "@/agent/lib/app-url";
import { SessionExpiredBanner } from "@/agent/lib/client-actions";
import { needsYou } from "@/agent/lib/activity/list";
import { cn } from "@/agent/lib/utils";
import { AddFiles, Attached, DropHere, OwnWords, useAttach } from "./attach";
import { Composer } from "./Composer";
import { ComputerPanel } from "./ComputerPanel";
import { History } from "./History";
import { MemoryPanel } from "./MemoryPanel";
import { MessageView } from "./Messages";
import { button, Problem } from "@/agent/components/shell/panel-ui";
import { Rails } from "./Rails";
import { SchedulePanel } from "./SchedulePanel";
import { useConversation, type Loaded } from "./use-conversation";
import { useLoad } from "@/agent/components/shell/use-load";
import { useVoice } from "./use-voice";
import { Welcome } from "./Welcome";
import { appsInWork, greeting, presenceText } from "@/agent/components/shell/words";
import { Yard } from "./Yard";
import { toAskAgain } from "./conversation-state";
import { headline } from "./yard-state";

type Side = "apps" | "memory" | "schedule" | "computer";
const SIDES: { id: Side; label: string; icon: typeof Boxes }[] = [
  { id: "apps", label: "Apps", icon: Boxes },
  { id: "memory", label: "Memory", icon: Brain },
  { id: "schedule", label: "Schedule", icon: CalendarClock },
  { id: "computer", label: "Computer", icon: Laptop },
];

interface TalkProps { initial: Loaded | null; workspace: WorkspaceData; yard: YardData | null }

export function Talk(props: TalkProps) {
  const { info } = useAssistant();
  // Until its first words, and not only until the switch is on.
  const [welcome, setWelcome] = useState(info?.isNew ?? false);
  if (!welcome) return <Conversation {...props} />;
  return <Welcome apps={props.workspace.services.length} onAwake={(id) => { window.history.replaceState(null, "", conversationHref(id)); setWelcome(false); }} />;
}

/** The front of Switchyard: a conversation, and beside it everything it is about. */
function Conversation({ initial, workspace: initialWorkspace, yard: initialYard }: TalkProps) {
  const { info } = useAssistant();
  const id = useSearchParams().get("c");
  const started = useCallback((next: string) => window.history.replaceState(null, "", conversationHref(next)), []);
  const talk = useConversation(id, initial, started);
  const files = useAttach(talk.send);
  const workspace = useWorkspacePolling(initialWorkspace, null);
  const { data: freshYard, load: loadYard } = useLoad<YardData>("/api/agent/yard", { every: 15_000, again: (event) => event.type === "apps" || event.type === "incident" });
  const yard = freshYard ?? initialYard;
  const [side, setSide] = useState<Side>("apps");
  /** In a narrow window everything beside the conversation lies over it. */
  const [sheet, setSheet] = useState(false);
  const sheetFocus = useDialogFocus<HTMLElement>(() => setSheet(false));
  // A tablet was turned: there is room for both again, and nothing may stay over the conversation.
  useEffect(() => {
    if (!sheet) return;
    const wide = window.matchMedia("(min-width: 64rem)");
    const close = () => setSheet(false);
    wide.addEventListener("change", close);
    return () => wide.removeEventListener("change", close);
  }, [sheet]);
  const [history, setHistory] = useState(false);
  // What was begun here is meant for this conversation, not for the one that is opened next.
  const [text, setText] = useDraft(`message: ${id ?? "a new one"}`, "");
  const box = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);

  useLive((event) => {
    if (event.type === "apps" || (event.type === "activity" && event.entry.target)) {
      void refreshWorkspace();
      void loadYard();
    }
  });

  const answer = talk.messages.findLast((message) => message.role === "assistant");
  const answering = answer?.status === "streaming";
  // Why there is no answer yet stands where it will come, and not a second time at the top.
  const note = answering && !answer.content && info && ["thinking", "starting"].includes(info.presence) ? info.note : "";
  const again = talk.sending === null ? toAskAgain(talk.messages) : null;
  const send = useCallback(async (what: string, source: "chat" | "voice" = "chat"): Promise<boolean> => {
    if (!what.trim()) return false;
    if (await files.send(what.trim(), source)) return true;
    // It did not arrive: give the words back. Something else can have been typed since.
    setText((now) => together(what, now));
    return false;
  }, [files, setText]);

  const approvals = useMemo(() => new Map(talk.approvals.map((approval) => [approval.id, approval])), [talk.approvals]);
  const atWork = useJobs("coding").filter((job) => job.state === "running" && job.conversationId === id);
  const waiting = useMemo(() => talk.approvals.filter((approval) => approval.status === "waiting"), [talk.approvals]);
  const voice = useVoice({
    info, conversation: id, answer, waiting: waiting[0],
    onHeard: (heard) => send(heard, "voice"), onStop: () => { if (answering) void talk.stop(); },
  });
  const workingOn = useMemo(() => appsInWork(talk.messages.flatMap(({ status, steps }) => steps.filter(({ helper }) => helper || status === "streaming"))), [talk.messages]);
  // The list is loaded anew all the time. Only another address is news for what was said.
  const addresses = JSON.stringify(workspace.services.flatMap((service) => (service.kind === "database" ? [] : service.domains.map((domain) => [domain.host, appUrl(domain)]))));
  const pages = useMemo(() => new Map(JSON.parse(addresses) as [string, string][]), [addresses]);
  const waitingFor = useMemo(() => waiting.flatMap((approval) => (approval.plan.target ? [approval.plan.target.id] : [])), [waiting]);

  // Something is said right now, whatever the engine is doing.
  const connecting = voice.inCall && voice.state === "opening";
  const quiet = voice.muted && voice.state === "listening";
  const presence: Presence = !info ? "off"
    : connecting ? "starting" : quiet ? "ready"
    : voice.state === "listening" || voice.state === "speaking" ? voice.state
      : voice.state === "understanding" || talk.sending !== null ? "thinking"
        : waiting.length > 0 && !answering ? "waiting"
          : info.presence;

  // New words push the page down, unless the reader has scrolled up.
  const empty = !id && !talk.sending;
  const [atEnd, setAtEnd] = useState(true);
  const length = talk.messages.reduce((sum, message) => sum + message.content.length + message.steps.length, 0) + talk.messages.length + (talk.sending ? 1 : 0) + waiting.length + atWork.length;
  useEffect(() => {
    const element = scroller.current;
    if (!element || !atEnd || empty) return;
    // Called once at the start, and whenever a note or a longer message takes room away.
    const stay = new ResizeObserver(() => element.scrollTo({ top: element.scrollHeight }));
    stay.observe(element);
    return () => stay.disconnect();
  }, [length, atEnd, id, empty]);
  // The greeting is read from its beginning, also where it doesn't fit.
  useEffect(() => { if (empty) scroller.current?.scrollTo({ top: 0 }); }, [empty]);

  // Earlier messages come in above, and what somebody is reading stays where it is, also if they scrolled on in the meantime.
  const below = useRef<number | null>(null);
  const first = talk.messages[0]?.id;
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element && below.current !== null) element.scrollTop = element.scrollHeight - below.current;
    below.current = null;
  }, [first]);
  const goBack = () => {
    if (talk.goingBack) return;
    const element = scroller.current;
    below.current = element && element.scrollHeight - element.scrollTop;
    void talk.goBack();
  };

  const pick = (next: string | null) => {
    setHistory(false);
    setAtEnd(true);
    window.history.pushState(null, "", conversationHref(next));
  };
  /** What a button has put into the field. Nobody typed it, so the next one takes its place. */
  const asked = useRef("");
  const ask = (what: string) => {
    const before = asked.current;
    asked.current = what;
    setText((now) => together(now === before ? "" : now, what));
    setSheet(false);
    window.requestAnimationFrame(() => box.current?.querySelector("textarea")?.focus());
  };

  const name = info?.name ?? "Friday";
  // What stopped the last question says also what is wrong with the brain.
  const stuck = info?.presence === "problem" && info.note !== answer?.problem ? info.note : "";
  const problem = talk.problem || voice.problem || (stuck && !info?.brain ? `${stuck} Choose one under Brain.` : stuck);
  return (
    <main {...files.area} className="relative grid h-[calc(100dvh-4rem-env(safe-area-inset-bottom))] min-w-0 lg:h-dvh lg:grid-cols-[minmax(0,1.08fr)_minmax(0,1fr)]">
      <SessionExpiredBanner />
      <Rails presence={presence} level={voice.level} from={box} column={column} workingOn={side === "apps" ? workingOn : NONE} waitingFor={side === "apps" ? waitingFor : NONE} />

      <section ref={column} aria-label="Conversation" className="relative flex min-h-0 min-w-0 flex-col">
        {files.over && <DropHere name={name} />}
        <header className="z-[2] flex items-center gap-2 px-4 pt-3.5 sm:px-6">
          <h1 className="display text-[19px]">{name}</h1>
          <p role="status" className="min-w-0 flex-1 truncate text-[13px] text-[var(--color-fg-muted)]">
            {connecting ? "connecting…" : quiet ? "microphone muted" : presenceText(presence, presence === info?.presence && presence !== "problem" && !note ? info.note : "")}
          </p>
          {info && <Privacy info={info} />}
          <button type="button" onClick={() => setHistory(true)} title="Earlier conversations" className={button.quiet}><MessagesSquare className="size-[18px]" aria-hidden="true" /><span className="sr-only">Earlier conversations</span></button>
          {!empty && <button type="button" onClick={() => pick(null)} title="Start a new conversation" className={button.quiet}><SquarePen className="size-[18px]" aria-hidden="true" /><span className="sr-only">Start a new conversation</span></button>}
          <button type="button" onClick={() => setSheet(true)} title="Apps, memory, schedule, computer" className={cn(button.quiet, "relative lg:hidden")}>
            <Boxes className="size-[18px]" aria-hidden="true" /><span className="sr-only">Apps, memory, schedule and computer</span>
            {!headline(workspace.services, yard).ok && <span className="absolute right-1.5 top-1 size-2 rounded-full bg-[var(--color-danger)]"><span className="sr-only">Something needs a look</span></span>}
          </button>
        </header>

        <div
          ref={scroller}
          onScroll={(event) => {
            const element = event.currentTarget, rest = element.scrollHeight - element.scrollTop;
            if (below.current !== null) below.current = rest;
            setAtEnd(rest - element.clientHeight < 80);
          }}
          className="z-[2] min-h-0 flex-1 overflow-y-auto overscroll-contain [mask-image:linear-gradient(to_bottom,transparent,black_18px,black_calc(100%-26px),transparent)]"
        >
          <div className="mx-auto flex min-h-full w-full max-w-[47rem] flex-col justify-end gap-5 px-4 pb-7 pt-6 sm:px-6">
            {empty ? (
              <Hello name={name} owner={info?.ownerName ?? ""} waits={info?.waiting ?? 0} services={workspace.services} yard={yard} onAsk={(what) => void send(what)} />
            ) : (
              <>
                {talk.earlier && <button type="button" onClick={goBack} aria-disabled={talk.goingBack || undefined} className={cn(button.quiet, "self-center aria-disabled:opacity-50")}>Show earlier messages</button>}
                {talk.loading && <p role="status" className="py-10 text-center text-sm text-[var(--color-fg-subtle)]">Opening the conversation…</p>}
                {talk.messages.map((message) => (
                  <MessageView
                    key={message.id}
                    message={message}
                    approvals={approvals}
                    onApproval={talk.changeApproval}
                    onSay={voice.on ? voice.say : undefined}
                    onStopHelper={talk.stop}
                    note={message === answer ? note : undefined}
                    pages={pages}
                    onRetry={again && message === talk.messages.at(-1) ? () => void talk.send(again, "chat", true) : undefined}
                  />
                ))}
                {atWork.map((job) => (
                  <div key={job.id} className="rounded-2xl border border-[var(--color-rule)] bg-[var(--color-surface)]/60 px-4 py-3"><JobLine job={job} /></div>
                ))}
                {talk.sending && !talk.messages.some((message) => message.role === "owner" && message.content === talk.sending && message.id > (answer?.id ?? "")) && (
                  <div className="flex justify-end opacity-70">
                    <p className="max-w-[82%] whitespace-pre-wrap break-words rounded-[18px] rounded-br-md border border-[var(--color-mine-border)] bg-[var(--color-mine)] px-4 py-2.5 text-[15px] leading-relaxed"><OwnWords text={talk.sending} /></p>
                  </div>
                )}
              </>
            )}
          </div>
        </div>

        <div className="z-[2] mx-auto w-full max-w-[47rem] px-4 pb-4 pt-[4.4rem] sm:px-6 sm:pb-6">
          {!atEnd && !empty && (
            <button type="button" onClick={() => setAtEnd(true)} className="absolute bottom-40 left-1/2 z-[3] inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] px-3 py-1.5 text-xs shadow-lg">
              <ArrowDown className="size-3.5" aria-hidden="true" /> Newest
            </button>
          )}
          <div ref={box}>
            {problem && <div className="mb-2"><Problem text={problem} /></div>}
            {info && !info.on && <p className="mb-2 px-1 text-[13.5px] text-[var(--color-fg-muted)]">{name} is asleep. <Link href="/agent/settings#assistant" className="text-[var(--color-fg)] underline underline-offset-2">Wake it up in the settings</Link></p>}
            {voice.hint && <p role="status" className="mb-2 px-1 text-[13px] text-[var(--color-fg-muted)]">{voice.hint}</p>}
            <Composer
              name={name}
              text={text}
              onText={setText}
              onSend={() => { const what = text; setText(""); void send(what); }}
              onStop={() => { voice.stop(); void talk.stop(); }}
              answering={answering}
              disabled={!info || talk.sending !== null || !files.ready}
              voice={voice}
              start={(
                <>
                  {!talk.sending && <Attached files={files} brain={info?.brain} offer={!answering && !text.trim()} onSay={(words) => void send(words)} />}
                  <AddFiles onFiles={files.add} />
                </>
              )}
            />
          </div>
        </div>
        {history && <History name={name} current={id} onPick={pick} onClose={() => setHistory(false)} />}
      </section>

      <aside
        ref={sheet ? sheetFocus : undefined}
        {...(sheet ? { role: "dialog", "aria-modal": true } : {})}
        aria-label="Beside the conversation"
        className={cn(
          "min-h-0 min-w-0 flex-col border-l border-[var(--color-rule)] bg-[var(--color-yard)] lg:flex",
          // The ground of the map. Under text it would only be in the way.
          side === "apps" && "[background-image:radial-gradient(circle_at_1px_1px,var(--color-canvas-dots)_1px,transparent_1.2px)] [background-size:22px_22px]",
          sheet ? "fixed inset-0 z-50 flex pt-[env(safe-area-inset-top)]" : "hidden",
        )}
      >
        <div className="z-[3] flex items-center gap-1 px-4 pt-3 xl:px-6">
          <div role="tablist" aria-label="Beside the conversation" className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none]">
            {SIDES.map(({ id: which, label, icon: Icon }) => (
              <button
                key={which}
                type="button"
                role="tab"
                id={`side-${which}`}
                aria-selected={side === which}
                aria-controls="side-panel"
                onClick={() => setSide(which)}
                className={cn(
                  "inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-2 text-[13px] transition-colors sm:py-1.5",
                  side === which ? "bg-[var(--color-surface-hover)] text-[var(--color-fg)]" : "text-[var(--color-fg-muted)] hover:text-[var(--color-fg)]",
                )}
              >
                {/* On a phone the four words need the room, and so does the way back. */}
                <Icon className="hidden size-3.5 sm:block" aria-hidden="true" /> {label}
              </button>
            ))}
          </div>
          <button type="button" onClick={() => setSheet(false)} title="Close" className={cn(button.quiet, "shrink-0 lg:hidden")}><X className="size-[18px]" aria-hidden="true" /><span className="sr-only">Close</span></button>
        </div>
        <div role="tabpanel" id="side-panel" aria-labelledby={`side-${side}`} className="flex min-h-0 flex-1 flex-col">
          {side === "apps" ? <Yard workspace={workspace} yard={yard} name={name} workingOn={workingOn} waitingFor={waitingFor} onAsk={ask} onOpen={(conversation) => { setSheet(false); pick(conversation); }} />
            : side === "memory" ? <MemoryPanel name={name} conversationId={id} />
              : side === "schedule" ? <SchedulePanel name={name} onAsk={ask} />
                : <ComputerPanel name={name} />}
        </div>
      </aside>
    </main>
  );
}

const NONE: readonly string[] = [];
const together = (...texts: string[]) => texts.filter((text) => text.trim()).join("\n");

/** From what is really set up: a model on this computer, and no way out for the assistant. */
function Privacy({ info }: { info: AssistantInfo }) {
  return (
    <Link href="/agent/brain" title={info.brain ? `Answers come from ${info.brain.label}` : undefined} className="inline-flex min-h-7 min-w-0 items-center gap-1.5 rounded-full border border-[var(--color-rule)] bg-[var(--color-bg)]/80 px-2.5 py-1 text-xs max-sm:min-w-9 max-sm:justify-center text-[var(--color-fg-muted)] hover:border-[var(--color-border-strong)] hover:text-[var(--color-fg)]">
      {info.privacy.private ? <Lock className="size-3 shrink-0 text-[var(--color-ok)]" aria-hidden="true" /> : <Cloud className="size-3 shrink-0" aria-hidden="true" />}
      <span className="truncate max-sm:sr-only">{info.privacy.text}</span>
    </Link>
  );
}

/** This one the kits do. In the conversation it could only say so. */
const FILMS = "Set up films for the living room";
const IDEA = "rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)]/80 px-3.5 py-2 text-[14px] transition-colors hover:border-[var(--color-brand)] hover:bg-[var(--color-surface-hover)]";

const hour = () => new Date().getHours();
const never = () => () => {};

function Hello({ name, owner, waits, services, yard, onAsk }: {
  name: string; owner: string; waits: number; services: WorkspaceData["services"]; yard: YardData | null; onAsk: (text: string) => void;
}) {
  // The server does not know what time it is where the owner sits.
  const now = useSyncExternalStore(never, hour, () => null);
  const state = headline(services, yard);
  const hello = now === null ? "Hello." : greeting(now);
  const ideas = services.length === 0
    ? ["Put a page online for my shop", FILMS, "What can you do?"]
    : [state.ok ? "Is everything OK?" : `What is wrong with ${state.about}?`, "Put a page online for my shop", FILMS, "What did you do last night?"];
  return (
    <div className="my-auto pb-6">
      <h2 className="display text-[clamp(2.2rem,4.2vw,3.1rem)]">
        {owner ? hello.replace(/\.$/, `, ${owner}.`) : hello}
        <span className={cn("block text-balance", state.ok ? "text-[var(--color-fg-subtle)]" : "text-[var(--color-warn)]")}>{state.text}</span>
      </h2>
      {waits > 0 && (
        <Link href="/agent/activity" className="group mt-4 inline-flex items-center gap-2 text-[16px] font-medium text-[var(--color-warn)] underline-offset-4 hover:underline">
          {needsYou(waits, 0)}
          <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
        </Link>
      )}
      <p className="mt-4 max-w-[29rem] text-[16px] leading-relaxed text-[var(--color-fg-muted)]">
        I&apos;m {name}. Tell me what you need in your own words. I can put things online, look after them, and tell you when something breaks.
      </p>
      <div className="mt-6 flex flex-wrap gap-2.5">
        {ideas.map((idea) => idea === FILMS
          ? <Link key={idea} href="/agent/kits" className={IDEA}>{idea}</Link>
          : <button key={idea} type="button" onClick={() => onAsk(idea)} className={IDEA}>{idea}</button>)}
      </div>
    </div>
  );
}

export type { Approval };
