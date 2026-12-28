"use client";

import { useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { RefreshCw, Unplug } from "lucide-react";

import { ErrorDetails } from "@/agent/components/ErrorDetails";
import { useAgain } from "@/agent/components/shell/use-load";

export function DokployUnavailable({ scrubbedDetails }: { scrubbedDetails?: string } = {}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  /** Without a word on the button: a screen reader would read out every try. */
  const [trying, tryAgain] = useTransition();
  useAgain(!trying, () => tryAgain(() => router.refresh()));

  return (
    <main className="mx-auto max-w-xl px-6 py-24">
      <div role="alert" className="rounded-2xl border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] p-8">
        <Unplug aria-hidden="true" className="mb-4 size-8 text-[var(--color-warn)]" />
        <h1 className="text-xl font-semibold tracking-tight">Your apps can&apos;t be shown right now</h1>
        <p className="mt-2 text-sm text-[var(--color-fg-muted)]">
          Switchyard can&apos;t reach Dokploy, the program that runs them. That is normal for a minute or two after the computer
          was started or Dokploy was updated. Your apps don&apos;t need it to go on running, and this page comes back by itself.
        </p>
        <p className="mt-3 text-sm text-[var(--color-fg-muted)]">
          If it stays like this, restart the computer Switchyard runs on. Or open a terminal there (on Windows: PowerShell) and
          type <code className="whitespace-nowrap">npx switchyard-cli up</code>, on Linux with <code>sudo</code> in front. That starts what is
          missing and leaves your apps alone. If nothing helps, an owner can put everything back from a copy, under{" "}
          <Link href="/agent/settings#backups" className="text-[var(--color-fg)] underline underline-offset-2">Backups</Link>.
        </p>
        <details className="mt-4 text-sm text-[var(--color-fg-muted)]">
          <summary className="cursor-pointer">Did Dokploy get another address?</summary>
          <p className="mt-2">
            Then tell Switchyard: type <code className="break-words">npx switchyard-cli config set dokployUrlInContainer</code> and the new address
            behind it, on Linux with <code>sudo</code> in front, too. If you run Switchyard from its source, the address
            is <code>DOKPLOY_URL</code> in <code>.env.local</code>.
          </p>
        </details>
        {scrubbedDetails && <ErrorDetails scrubbedDetails={scrubbedDetails} />}
        <button
          type="button"
          disabled={pending}
          onClick={() => startTransition(() => router.refresh())}
          className="mt-6 inline-flex items-center gap-2 rounded-lg bg-[var(--color-brand-strong)] px-4 py-2 text-sm font-medium text-white hover:bg-[var(--color-brand-deep)] disabled:opacity-60"
        >
          <RefreshCw aria-hidden="true" className="size-4" />
          {pending ? "Trying…" : "Try again"}
        </button>
      </div>
    </main>
  );
}
