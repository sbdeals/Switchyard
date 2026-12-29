import { NEW_PASSWORD, SHOW_PASSWORD } from "@/agent/components/settings/sign-in-words";
import { ToType } from "./ToType";

/** What to do without the password. Whoever is at the computer itself always gets in. */
export function ForgottenPassword() {
  return (
    <ol className="grid list-decimal gap-2.5 pl-4 text-[13px] leading-relaxed text-[var(--color-fg-muted)] marker:text-[var(--color-fg-subtle)]">
      <li>Did you set Switchyard up with its desktop app? Click its icon beside the clock with the right mouse button. “Show sign-in details…” has the password.</li>
      <li>
        If not, open a terminal at the computer Switchyard runs on (on Windows: PowerShell). This shows the password that it was set up with. On Linux, put{" "}
        <code>sudo</code> in front:
        <ToType text={SHOW_PASSWORD} />
      </li>
      <li>
        Has it been changed since, or is it for somebody else? This makes a new one and shows it. On Linux, put <code>sudo</code> in front of both
        words <code>docker</code>. If the account isn&apos;t the owner&apos;s, add a space and its email at the end:
        <ToType text={NEW_PASSWORD} />
        Whoever is signed in stays signed in. Once you are in, Settings can sign them out.
      </li>
    </ol>
  );
}
