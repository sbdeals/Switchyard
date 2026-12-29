"use client";

import { useActionState, useEffect, useRef, useState } from "react";

import { Mark } from "@/agent/components/shell/Mark";
import { BY_HAND } from "@/agent/lib/backup/by-hand";
import { cn } from "@/agent/lib/utils";
import { goOn, stayedOnce } from "@/agent/lib/own-address";
import { PASSWORD_HINT, PASSWORD_PATTERN } from "@/agent/lib/password-rule";
import { loginAction, signupAction, type LoginState } from "./actions";
import { ForgottenPassword } from "./ForgottenPassword";
import { LostPhone } from "./LostPhone";
import { stays } from "./stays";

const initialState: LoginState = {};
const signIn = stays(loginAction);
const signUp = stays(signupAction);

const inputClass =
  "min-w-0 rounded-lg border border-[var(--color-border-control)] bg-[var(--color-surface)] px-3 py-2 text-sm outline-none focus:border-[var(--color-brand)] focus-visible:ring-2 focus-visible:ring-[var(--color-brand)]/50 max-lg:min-h-10 max-sm:text-base";
const linkClass = "text-xs text-[var(--color-fg-muted)] transition-colors hover:text-[var(--color-brand)]";

/** `waiting`: the account whose password was right and that still needs a code. `first`: there is no account yet. */
export function LoginForm({ nextPath, waiting, expired, first }: { nextPath: string; waiting: string | null; expired: boolean; first: boolean }) {
  const [mode, setMode] = useState<"signin" | "signup">(first ? "signup" : "signin");
  const signup = mode === "signup" && !waiting;

  // One hook per action so flipping the mode never rebinds a pending form. Both steps of
  // signing in share one, so that the second can say why it went back to the first.
  const [loginState, loginFormAction, loginPending] = useActionState(signIn, initialState);
  const [signupState, signupFormAction, signupPending] = useActionState(signUp, initialState);
  const state = signup ? signupState : loginState;
  const { go } = state;
  const [spare, setSpare] = useState(false);
  // What was wrong with the one kind of code says nothing about the other.
  const [past, setPast] = useState<LoginState | null>(null);
  // Signed in, and on the way to the page.
  const pending = !!go || (signup ? signupPending : loginPending);
  useEffect(() => { if (go) void goOn(go, nextPath); }, [go, nextPath]);
  useEffect(stayedOnce, []);

  // After an answer the keyboard is where the next thing has to be typed.
  const next = useRef<HTMLInputElement>(null);
  useEffect(() => { if (state !== initialState) next.current?.focus(); }, [state, waiting]);

  return (
    <form action={signup ? signupFormAction : loginFormAction} className="flex flex-col gap-3 max-lg:[&_button]:min-h-10">
      <div className="mb-5 flex flex-col items-center text-center">
        <Mark className="mb-3 size-11" />
        <h1 className="display text-2xl leading-tight">{waiting ? (spare ? "Now a spare code" : "Now the code from your phone") : signup ? "Create an account" : "Sign in to Switchyard"}</h1>
        <p className="mt-1.5 text-sm text-[var(--color-fg-muted)] text-balance">
          {waiting ? (spare ? "One of the ten you kept when you turned on two-step sign-in. Each of them works once." : "Open the app for codes on your phone and type the six digits it shows for Switchyard.")
            : signup ? "The first account is the owner's. After that, the owner invites people."
              : expired ? "Your session expired. Sign in again." : "With the email and password you chose for it."}
        </p>
      </div>
      <input type="hidden" name="next" value={nextPath} />
      {waiting ? <CodeFields email={waiting} field={next} trust={state.trust} spare={spare} onSpare={() => { setSpare(!spare); setPast(state); }} /> : (
        <>
          {signup ? (
            <label className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-[var(--color-fg-muted)]">Name</span>
              <input
                type="text"
                name="name"
                autoComplete="name"
                required
                autoFocus
                defaultValue={state.name}
                placeholder="Ada Lovelace"
                className={inputClass}
              />
            </label>
          ) : null}
          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-[var(--color-fg-muted)]">Email</span>
            <input
              ref={state.email ? undefined : next}
              type="email"
              name="email"
              autoComplete="username"
              required
              autoFocus={!signup}
              defaultValue={state.email}
              placeholder="you@example.com"
              className={inputClass}
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-[var(--color-fg-muted)]">Password</span>
            <input
              ref={state.email ? next : undefined}
              type="password"
              name="password"
              autoComplete={signup ? "new-password" : "current-password"}
              required
              pattern={signup ? PASSWORD_PATTERN : undefined}
              title={signup ? PASSWORD_HINT : undefined}
              aria-describedby={signup ? "password-rule" : undefined}
              className={inputClass}
            />
          </label>
          {signup && <p id="password-rule" className="-mt-1.5 text-xs text-[var(--color-fg-muted)]">{PASSWORD_HINT}</p>}
        </>
      )}

      {state.error && state !== past && !pending ? (
        <p
          role="alert"
          className="rounded-lg border border-[var(--color-danger)]/40 bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]"
        >
          {state.error}
        </p>
      ) : null}
      {state.broken && !pending && (
        <p className="text-xs leading-relaxed text-[var(--color-fg-muted)]">
          If it stays like this, you can put everything back from a copy without signing in. <a href={BY_HAND} target="_blank" rel="noreferrer" className="font-medium text-[var(--color-brand)] underline underline-offset-2">How to do that</a>
        </p>
      )}

      <button
        type="submit"
        disabled={pending}
        className="mt-1 rounded-lg bg-[var(--color-brand-strong)] px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-[var(--color-brand-deep)] disabled:cursor-not-allowed disabled:opacity-60"
      >
        {signup
          ? pending
            ? "Creating account…"
            : "Create account"
          : pending
            ? "Signing in…"
            : "Sign in"}
      </button>

      {waiting ? (
        <>
          <button type="submit" name="again" value="1" formNoValidate disabled={pending} className={linkClass}>
            Not {waiting}? Start again
          </button>
          <Help title="Lost your phone?"><LostPhone /></Help>
        </>
      ) : (
        <>
          {first && (
            <button type="button" onClick={() => setMode(signup ? "signin" : "signup")} className={linkClass}>
              {signup ? "Already have an account? Sign in" : "No account yet? Create one"}
            </button>
          )}
          {!signup && <Help title="Forgot your password?"><ForgottenPassword /></Help>}
        </>
      )}
    </form>
  );
}

const Help = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <details className="mt-3 border-t border-[var(--color-rule)] pt-3">
    <summary className={cn(linkClass, "w-fit cursor-pointer")}>{title}</summary>
    <div className="mt-3">{children}</div>
  </details>
);

/** One field for both kinds of codes. Only the keyboard of a phone has to know which one comes. */
function CodeFields({ email, field, trust, spare, onSpare }: {
  email: string; field: React.RefObject<HTMLInputElement | null>; trust?: boolean; spare: boolean; onSpare: () => void;
}) {
  return (
    <>
      {/* For the password manager: whose code it is. */}
      <input type="text" autoComplete="username" value={email} readOnly tabIndex={-1} aria-hidden="true" className="sr-only" />
      <div className="flex flex-col gap-1.5">
        <div className="flex items-baseline justify-between gap-3">
          <label htmlFor="code" className="text-xs font-medium text-[var(--color-fg-muted)]">{spare ? "Spare code" : "Code"}</label>
          <button type="button" onClick={() => { onSpare(); field.current?.focus(); }} className={cn(linkClass, "max-lg:!min-h-0")}>
            {spare ? "Use the code from the phone" : "Use a spare code instead"}
          </button>
        </div>
        <input
          ref={field}
          id="code"
          name="code"
          type="text"
          inputMode={spare ? "text" : "numeric"}
          autoComplete="one-time-code"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          required
          autoFocus
          placeholder={spare ? "a1B2c-D3e4F" : "123 456"}
          className={cn(inputClass, "py-2.5 text-center font-mono !text-xl tracking-[0.18em]")}
        />
      </div>
      <label className="flex cursor-pointer items-start gap-2.5 py-1 text-sm">
        <input type="checkbox" name="trust" defaultChecked={trust} className="mt-0.5 size-4 shrink-0 accent-[var(--color-brand-strong)]" />
        <span>
          Trust this browser for 30 days
          <span className="block text-xs text-[var(--color-fg-muted)]">Then only your password is asked for here.</span>
        </span>
      </label>
    </>
  );
}
