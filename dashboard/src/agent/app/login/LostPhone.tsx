import { WAY_BACK } from "@/agent/components/settings/sign-in-words";
import { ToType } from "./ToType";

/** What to do without the phone. Stands on the sign-in page and in the settings. */
export function LostPhone() {
  return (
    <ol className="grid list-decimal gap-2.5 pl-4 text-[13px] leading-relaxed text-[var(--color-fg-muted)] marker:text-[var(--color-fg-subtle)]">
      <li>Use one of your spare codes instead of the code from the phone.</li>
      <li>
        No spare codes either? Then the owner can turn two-step sign-in off at the computer Switchyard runs on. Open a terminal there (on Windows: PowerShell) and
        type this. On Linux, put <code>sudo</code> in front of both words <code>docker</code>:
        <ToType text={WAY_BACK} />
      </li>
      <li>From then on your password is enough. Turn two-step sign-in on again with your new phone, in Settings under “Sign-in”.</li>
    </ol>
  );
}
