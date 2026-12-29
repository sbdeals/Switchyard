"use client";

import { useActionState, useState } from "react";

import { PASSWORD_HINT, PASSWORD_PATTERN } from "@/lib/password-rule";
import { loginAction, signupAction, type LoginState } from "./actions";

const initialState: LoginState = {};

const inputClass =
  "min-w-0 rounded-lg border border-[var(--color-border-control)] bg-[var(--color-surface)] px-3 py-2 text-sm outline-none focus:border-[var(--color-brand)] focus-visible:ring-2 focus-visible:ring-[var(--color-brand)]/50 max-lg:min-h-10 max-sm:text-base";

export function LoginForm({ nextPath, waitingEmail }: { nextPath: string; waitingEmail?: string }) {
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const signup = mode === "signup";

  // One hook per action so flipping the mode never rebinds a pending form.
  const [loginState, loginFormAction, loginPending] = useActionState(loginAction, { codeFor: waitingEmail });
  const [signupState, signupFormAction, signupPending] = useActionState(signupAction, initialState);
  const state = signup ? signupState : loginState;
  const pending = signup ? signupPending : loginPending;

  if (state.codeFor) {
    return (
      <form action={signup ? signupFormAction : loginFormAction} className="flex flex-col gap-3 max-lg:[&_button]:min-h-10">
        <input type="hidden" name="next" value={nextPath} />
        <p className="break-all text-sm text-[var(--color-fg-muted)]">{state.codeFor}</p>
        <label className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-[var(--color-fg-muted)]">Authenticator code or spare code</span>
          <input type="text" name="code" autoComplete="one-time-code" autoCapitalize="none" spellCheck={false}
            required autoFocus className={inputClass} placeholder="123456 or a1B2c-D3e4F" />
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" name="trust" defaultChecked={state.trust} />
          Trust this browser for 30 days
        </label>
        {state.error && <p role="alert" className="text-sm text-[var(--color-danger)]">{state.error}</p>}
        <button type="submit" disabled={pending}
          className="rounded-lg bg-[var(--color-brand-strong)] px-3 py-2 text-sm font-medium text-white disabled:opacity-60">
          {pending ? "Verifying…" : "Verify and sign in"}
        </button>
        <button type="submit" name="again" value="1" disabled={pending} formNoValidate
          className="text-xs text-[var(--color-fg-muted)] hover:text-[var(--color-brand)]">
          Back to password
        </button>
      </form>
    );
  }

  return (
    <form action={signup ? signupFormAction : loginFormAction} className="flex flex-col gap-3 max-lg:[&_button]:min-h-10">
      <input type="hidden" name="next" value={nextPath} />
      {signup ? (
        <label className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-[var(--color-fg-muted)]">Name</span>
          <input
            type="text"
            name="name"
            autoComplete="name"
            required
            autoFocus
            placeholder="Ada Lovelace"
            className={inputClass}
          />
        </label>
      ) : null}
      <label className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-[var(--color-fg-muted)]">Email</span>
        <input
          type="email"
          name="email"
          autoComplete="username"
          required
          autoFocus={!signup}
          placeholder="you@example.com"
          className={inputClass}
        />
      </label>
      <label className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-[var(--color-fg-muted)]">Password</span>
        <input
          type="password"
          name="password"
          autoComplete={signup ? "new-password" : "current-password"}
          required
          pattern={signup ? PASSWORD_PATTERN : undefined}
          title={signup ? PASSWORD_HINT : undefined}
          className={inputClass}
        />
      </label>

      {state.error ? (
        <p
          role="alert"
          className="rounded-lg border border-[var(--color-danger)]/40 bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]"
        >
          {state.error}
        </p>
      ) : null}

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

      <button
        type="button"
        onClick={() => setMode(signup ? "signin" : "signup")}
        className="text-xs text-[var(--color-fg-muted)] transition-colors hover:text-[var(--color-brand)]"
      >
        {signup
          ? "Already have an account? Sign in"
          : "No account yet? Create one — on a fresh install it becomes the admin"}
      </button>
    </form>
  );
}
