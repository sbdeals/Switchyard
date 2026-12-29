import { randomUUID } from "node:crypto";

import { DokployUnavailable } from "@/agent/components/DokployUnavailable";
import { ErrorPanel } from "@/agent/components/ErrorPanel";
import { redactErrorMessage } from "@/agent/lib/error-redaction";
import { classifyWorkspaceError } from "@/agent/lib/workspace-error";

/**
 * In the place of a page that couldn't be loaded. Dokploy being away for a
 * minute is something else than an error that waiting doesn't help against.
 * Call unstable_rethrow first: a redirect isn't a problem.
 */
export function CantLoad({ error, what }: { error: unknown; what: string }) {
  const kind = classifyWorkspaceError(error);
  const scrubbedDetails = redactErrorMessage(error, what);
  if (kind === "unreachable") return <DokployUnavailable scrubbedDetails={scrubbedDetails} />;
  const reference = randomUUID().slice(0, 8);
  console.error(`Page load failed (${reference}): ${scrubbedDetails}`);
  return (
    // For example, an account without an organization. "Sign out" in the frame is its way out.
    <ErrorPanel message={kind === "auth" ? scrubbedDetails : undefined} reference={reference} scrubbedDetails={scrubbedDetails}>
      {/* An empty address is this page: loads it again from the server. */}
      <a href="" className="rounded-lg bg-[var(--color-brand-strong)] px-4 py-2 text-sm font-medium text-white hover:bg-[var(--color-brand-deep)]">
        Try again
      </a>
    </ErrorPanel>
  );
}
