"use client";

import { useEffect, useRef, useState } from "react";
import { Download, ShieldCheck } from "lucide-react";
import { LostPhone } from "@/agent/app/login/LostPhone";
import { api, problemText } from "@/agent/components/shell/api";
import { button, field, Problem, Waiting } from "@/agent/components/shell/panel-ui";
import { useLoad } from "@/agent/components/shell/use-load";
import { forPrograms } from "@/agent/lib/own-address";
import { setSessionExpired } from "@/agent/lib/session-expiry";
import { cn } from "@/agent/lib/utils";
import { CopyButton } from "./CopyButton";
import { AtDokploy, More, Row, Section, STEPS } from "./Section";
import { spareCodesFile, spareWords } from "./sign-in-words";

const PATH = "/api/agent/sign-in";
interface State { on: boolean; email: string; byKey?: boolean; people?: string; spareLeft?: number }
interface Start { picture: string; address: string; key: string; spareCodes: string[] }
/** What is open in the page: turning it on goes from the password to the picture to the spare codes. */
type Step = { at: "password" } | ({ at: "picture" } & Start) | { at: "codes"; codes: string[]; first: boolean } | { at: "off" } | { at: "renew" } | { at: "others" };

export function SignInSection() {
  const { data, problem, setData, load } = useLoad<State>(PATH);
  const [step, setStep] = useState<Step | null>(null);
  const [note, setNote] = useState("");
  const [ending, setEnding] = useState(false);
  // The buttons are gone while a step is open. This one gets the keyboard when they come back.
  const [back, setBack] = useState<"start" | "off" | "renew" | "others" | null>(null);
  const open = (next: Step) => { setNote(""); setStep(next); };
  const close = (to: typeof back) => { setBack(to); setStep(null); };

  const endOthers = async (typed?: { password: string; code: string }) => {
    await api(`${PATH}/others`, { method: "DELETE", ...(typed && { body: typed }) });
    setNote("Done. Everywhere else, this account has to sign in again.");
  };
  async function endNow() {
    if (ending) return;
    setEnding(true);
    setNote("");
    await endOthers().catch((error) => setNote(problemText(error)));
    setEnding(false);
  }
  /** Dokploy ends the old session when it is turned on or off. Something that asked in that moment may have taken it for a sign-out. */
  const changed = (next: State) => { setSessionExpired(false); setData({ ...data!, ...next }); };

  if (!data) return <Section title="Sign-in" line="What it takes to get in here.">{problem ? <Problem text={problem} /> : <Waiting lines={1} />}</Section>;
  const { on, email, byKey, people } = data;
  return (
    <Section title="Sign-in" line="These settings apply to your Dokploy account across the dashboard and Agent.">
      <Row
        title={
          <span className="flex items-center gap-2">
            {on && <ShieldCheck aria-hidden="true" className="size-[18px] shrink-0 text-[var(--color-ok)]" />}
            Two-step sign-in is {on ? "on" : "off"}
          </span>
        }
        line={on ? "Your password and a code from your phone are asked for." : "Whoever has your password gets in. With the second step, they would need your phone as well."}
        action={!step && (on
          ? <button type="button" autoFocus={back === "off"} onClick={() => open({ at: "off" })} className={button.plain}>Turn it off</button>
          : <button type="button" autoFocus={back === "start"} onClick={() => open({ at: "password" })} className={button.strong}>Turn it on</button>)}
      >
        {step?.at === "password" ? (
          <Ask
            email={email} line="First your password, so that it is really you." go="Go on" onCancel={() => close("start")}
            send={async ({ password }) => {
              try {
                setStep({ at: "picture", ...(await api<Start>(PATH, { body: { password } })) });
              } catch (error) {
                // It may have been turned on elsewhere since this page was opened.
                void load();
                throw error;
              }
            }}
          />
        ) : step?.at === "picture" ? (
          <Picture
            start={step} email={email} onCancel={() => close("start")}
            send={async (code) => { changed(await api<State>(PATH, { method: "PATCH", body: { on: true, code } })); setStep({ at: "codes", codes: step.spareCodes, first: true }); }}
          />
        ) : step?.at === "codes" && step.first ? (
          <Codes codes={step.codes} email={email} title="Now keep your ten spare codes" onDone={() => close("renew")} />
        ) : step?.at === "off" && (
          <Ask
            email={email} withCode line="Then your password alone is enough again, for you and for anybody who has it." go="Turn it off" onCancel={() => close("off")}
            send={async (typed) => { changed(await api<State>(PATH, { method: "PATCH", body: { on: false, ...typed } })); close("start"); }}
          />
        )}
      </Row>

      {on && !(step?.at === "codes" && step.first) && (
        <>
          <Row
            title="Spare codes"
            line={`Each gets you in once when your phone isn't there. ${spareWords(data?.spareLeft)}New ones end the old ones.`}
            action={!step && <button type="button" autoFocus={back === "renew"} onClick={() => open({ at: "renew" })} className={button.plain}>Make new ones</button>}
          >
            {step?.at === "renew" ? (
              <Ask
                email={email} line="The ten codes you have now stop working." go="Make new ones" onCancel={() => close("renew")}
                send={async ({ password }) => setStep({ at: "codes", codes: (await api<{ spareCodes: string[] }>(`${PATH}/spare-codes`, { body: { password } })).spareCodes, first: false })}
              />
            ) : step?.at === "codes" && <Codes codes={step.codes} email={email} title="Your ten new spare codes" onDone={() => close("renew")} />}
          </Row>
          <More title="What if I lose my phone?"><LostPhone /></More>
        </>
      )}
      {!(step?.at === "codes" && step.first) && (
        <Row
          title="Other browsers and phones"
          line={`Signs this account out everywhere but here. Do that if one of your devices got lost or was sold.${on ? " Browsers that you trust are asked for a code again, too." : ""}`}
          action={!step && <button type="button" autoFocus={back === "others"} aria-disabled={ending || undefined} onClick={() => (byKey ? open({ at: "others" }) : void endNow())} className={button.plain}>Sign them out</button>}
        >
          {step?.at === "others" ? (
            <Ask
              email={email} withCode line="The desktop app signed you in by itself, so show first that it is you." go="Sign them out" onCancel={() => close("others")}
              send={async (typed) => { await endOthers(typed); close("others"); }}
            />
          ) : note && <p role="status" className="text-[13px] text-[var(--color-fg-muted)]">{note}</p>}
        </Row>
      )}
      {people && <More title="How do I let somebody else in?"><SomebodyElse page={people} /></More>}
    </Section>
  );
}

/** Accounts are Dokploy's, and so is the page where the owner makes them. */
export function SomebodyElse({ page }: { page: string }) {
  return (
    <ol className={STEPS}>
      <li><AtDokploy page={page} /></li>
      <li>Choose “Invite member”, then “Initial password”. Type their email and a password for them. The role stays “Member”: an admin would see and change everything that you do.</li>
      <li>In the list, open the three dots beside them, “Edit permissions”, “Projects”. Pick what they may see.</li>
      <li>They sign in to the dashboard with that account. They can see the apps you selected. Only owners and admins can use the assistant and manage these settings.</li>
    </ol>
  );
}

/** Sends a form once at a time, and says what went wrong. */
function useSend() {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const send = async (work: () => Promise<void>): Promise<string> => {
    setBusy(true);
    setProblem("");
    const wrong = await work().then(() => "", problemText);
    setProblem(wrong);
    setBusy(false);
    return wrong;
  };
  return { busy, problem, send };
}

const codeField = {
  name: "code", type: "text", autoComplete: "one-time-code", autoCapitalize: "none", autoCorrect: "off", spellCheck: false, required: true,
  className: cn(field, "text-center font-mono !text-base tracking-[0.14em]"),
} as const;
/** For the password manager: whose password and whose code it is. */
const Whose = ({ email }: { email: string }) => <input type="text" autoComplete="username" value={email} readOnly tabIndex={-1} aria-hidden="true" className="sr-only" />;

function Ask({ email, line, go, withCode, send, onCancel }: {
  email: string; line: string; go: string; withCode?: boolean; send: (typed: { password: string; code: string }) => Promise<void>; onCancel: () => void;
}) {
  const { busy, problem, send: sendOnce } = useSend();
  const password = useRef<HTMLInputElement>(null);
  const code = useRef<HTMLInputElement>(null);
  return (
    <form
      className="relative grid gap-3 border-t border-[var(--color-rule)] pt-3.5 *:max-w-sm"
      onSubmit={(event) => {
        event.preventDefault();
        void sendOnce(() => send({ password: password.current!.value, code: code.current?.value ?? "" })).then((wrong) => {
          if (!wrong) return;
          // A code is only good for half a minute, so it is always typed again.
          if (code.current) code.current.value = "";
          (/password/i.test(wrong) || !code.current ? password.current : code.current)?.select();
        });
      }}
    >
      <p className="text-[13.5px] leading-relaxed text-[var(--color-fg-muted)]">{line}</p>
      <Whose email={email} />
      <label className="grid gap-1.5 text-[13px] text-[var(--color-fg-muted)]">
        Your password
        <input ref={password} type="password" name="password" autoComplete="current-password" required autoFocus className={cn(field, "text-[var(--color-fg)]")} />
      </label>
      {/* The desktop app makes the password and signs in by itself, so its owner may never have seen it. */}
      {/Electron\//.test(navigator.userAgent) && (
        <p className="text-[13px] leading-relaxed text-[var(--color-fg-muted)]">You don’t know it? The app chose it. Click Switchyard’s icon beside the clock with the right mouse button, and choose “Show sign-in details”.</p>
      )}
      {withCode && (
        <label className="grid gap-1.5 text-[13px] text-[var(--color-fg-muted)]">
          A code from your phone, or a spare code
          <input ref={code} {...codeField} className={cn(codeField.className, "text-[var(--color-fg)]")} />
        </label>
      )}
      <Problem text={problem} />
      <div className="flex gap-2">
        <button type="submit" disabled={busy} className={button.strong}>{go}</button>
        <button type="button" onClick={onCancel} className={button.quiet}>Cancel</button>
      </div>
    </form>
  );
}

function Picture({ start, email, send, onCancel }: { start: Start; email: string; send: (code: string) => Promise<void>; onCancel: () => void }) {
  const { busy, problem, send: sendOnce } = useSend();
  const form = useRef<HTMLFormElement>(null);
  const code = useRef<HTMLInputElement>(null);
  // With a mouse somebody scans with the phone and types here. On the phone itself the keyboard would hide the picture.
  useEffect(() => { (window.matchMedia("(pointer: fine)").matches ? code : form).current?.focus({ preventScroll: true }); }, []);
  return (
    <form
      ref={form}
      tabIndex={-1}
      className="relative grid gap-5 border-t border-[var(--color-rule)] pt-4 outline-none"
      onSubmit={(event) => {
        event.preventDefault();
        void sendOnce(() => send(code.current!.value)).then((wrong) => {
          if (!wrong || !code.current) return;
          code.current.value = "";
          code.current.focus();
        });
      }}
    >
      <Whose email={email} />
      <ol className="grid gap-5 text-[13.5px] leading-relaxed">
        <Numbered n={1}>
          <p>Open an app for codes on your phone.</p>
          <p className="text-[var(--color-fg-muted)]">Passwords on an iPhone, Google Authenticator or your password manager: any of them will do.</p>
        </Numbered>
        <Numbered n={2}>
          <p>Add a new entry there and scan this picture.</p>
          <p className="text-[var(--color-fg-muted)]">The app is on this device? <a href={start.address} className="text-[var(--color-brand)] underline-offset-4 hover:underline">Add it here without scanning</a></p>
          <div className="mt-2.5 flex flex-col gap-4 sm:flex-row sm:items-center sm:gap-6">
            {/* White in the dark as well: phones read it best that way. */}
            {/* eslint-disable-next-line @next/next/no-img-element -- made on this server a moment ago, nothing to optimize */}
            <img src={`data:image/svg+xml;utf8,${encodeURIComponent(start.picture)}`} alt="The picture to scan. The key below says the same." width={184} height={184} className="size-46 shrink-0 rounded-xl border border-[var(--color-border-strong)] bg-white p-1" />
            <div className="min-w-0">
              <p className="text-[13px] text-[var(--color-fg-muted)]">Can’t scan it? Type this key there:</p>
              <p className="mt-1 flex items-start gap-1">
                <code className="min-w-0 font-mono text-[13px] leading-relaxed [overflow-wrap:anywhere]">{start.key}</code>
                <CopyButton text={start.key.replaceAll(" ", "")} label="Copy the key" className="-mt-1 grid size-8 shrink-0 place-items-center rounded-md text-[var(--color-fg-muted)] transition-colors hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-fg)]" />
              </p>
            </div>
          </div>
        </Numbered>
        <Numbered n={3}>
          <label className="grid max-w-60 gap-1.5">
            Type the code it shows now.
            <input ref={code} {...codeField} inputMode="numeric" placeholder="123 456" />
          </label>
        </Numbered>
      </ol>
      <div className="grid gap-3 sm:pl-8">
        <Problem text={problem} />
        <div className="flex gap-2">
          <button type="submit" disabled={busy} className={button.strong}>Turn it on</button>
          <button type="button" onClick={onCancel} className={button.quiet}>Cancel</button>
        </div>
      </div>
    </form>
  );
}

function Numbered({ n, children }: { n: number; children: React.ReactNode }) {
  return (
    <li className="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-3">
      <span aria-hidden="true" className="display text-[17px] leading-[1.35] text-[var(--color-fg-subtle)]">{n}</span>
      <div className="min-w-0">{children}</div>
    </li>
  );
}

/** Shown once. Dokploy keeps them in a form that nobody can read back. */
function Codes({ codes, email, title, onDone }: { codes: string[]; email: string; title: string; onDone: () => void }) {
  const headline = useRef<HTMLParagraphElement>(null);
  useEffect(() => headline.current?.focus(), []);
  function save() {
    const file = URL.createObjectURL(new Blob([spareCodesFile({ codes, email, address: forPrograms(window.location.origin), day: new Date() })], { type: "text/plain" }));
    Object.assign(document.createElement("a"), { href: file, download: "switchyard-spare-codes.txt" }).click();
    window.setTimeout(() => URL.revokeObjectURL(file), 10_000);
  }
  return (
    <div className="grid gap-3.5 border-t border-[var(--color-rule)] pt-4">
      <div>
        <p ref={headline} tabIndex={-1} className="text-[14.5px] font-medium outline-none">{title}</p>
        <p className="mt-0.5 max-w-lg text-[13.5px] leading-relaxed text-[var(--color-fg-muted)]">If your phone is gone, each of them gets you in once. They are shown only now, so put them where you will find them without your phone.</p>
      </div>
      <ul className="grid max-w-md grid-cols-2 gap-x-6 gap-y-1.5 rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-code-bg)] px-4 py-3.5 font-mono text-[14px]">
        {codes.map((code) => <li key={code} className="select-all">{code}</li>)}
      </ul>
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={save} className={button.strong}><Download aria-hidden="true" className="size-4" />Save as a file</button>
        <CopyButton text={codes.join("\n")} label="Copy the codes" className={button.plain}>Copy</CopyButton>
        <button type="button" onClick={onDone} className={button.quiet}>I’ve kept them</button>
      </div>
    </div>
  );
}
