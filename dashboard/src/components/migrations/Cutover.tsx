"use client";

import { useEffect, useRef, useState } from "react";
import { ClipboardCheck, FlaskConical } from "lucide-react";
import { DownloadJson, heading, muted, panel, primary, secondary } from "@/components/planner-ui";
import { ApiError, apiFetch } from "@/lib/api-client";
import { sampleProfile, type Playbook, type PlaybookProfile } from "@/lib/migrations/playbook-types";
import { CutoverProfile, methodNames, targetNames } from "./CutoverProfile";
import { CutoverRunbook } from "./CutoverRunbook";

function unverifiedProfile(target: PlaybookProfile["target"]): PlaybookProfile {
  return {
    ...sampleProfile, target, schemaReady: false, rolesReady: false, logicalEnabled: false,
    replicaIdentityReady: false, rlsReady: false, bucketsReady: false, extensions: [],
    availableExtensions: [], poolerTested: false, pooler: "direct",
  };
}

export function Cutover() {
  const [profile, setProfile] = useState(() => unverifiedProfile(sampleProfile.target));
  const [sample, setSample] = useState(false);
  const [book, setBook] = useState<Playbook | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const result = useRef<HTMLHeadingElement>(null);
  const sampleButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if ((book || error) && document.activeElement === document.body) result.current?.focus();
  }, [book, error]);

  function update(patch: Partial<PlaybookProfile>) {
    // Switching targets invalidates all evidence, even if a field is hidden.
    setBook(null);
    setError("");
    if (patch.target) {
      setProfile(unverifiedProfile(patch.target));
      setSample(false);
    } else {
      setProfile({ ...profile, ...patch, ...(patch.pooler ? { poolerTested: false } : {}) });
    }
  }

  async function rehearse(input: PlaybookProfile) {
    setBusy(true);
    setError("");
    setBook(null);
    try {
      const response = await apiFetch("/api/migrations/playbook", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profile: input }), cache: "no-store", redirect: "error",
      });
      setBook(await response.json());
    } catch (cause) {
      setError(cause instanceof ApiError && cause.status === 400
        ? "Review the profile fields and supported settings."
        : "Couldn’t generate the playbook. Check your session and retry.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid items-start gap-5 lg:grid-cols-[23rem_minmax(0,1fr)]">
      <form className={panel} autoComplete="off" onSubmit={(event) => { event.preventDefault(); void rehearse(profile); }}>
        <fieldset className="min-w-0 space-y-4" disabled={busy}>
          <legend className={heading}>Cutover profile</legend>
          <p className={muted}>Use rehearsed measurements or try a 64 GiB production example.</p>
          <button type="button" ref={sampleButton} className={secondary} onClick={() => {
            setProfile(sampleProfile);
            setSample(true);
            void rehearse(sampleProfile);
          }}>
            <FlaskConical className="size-4" aria-hidden="true" /> Try Supabase sample
          </button>
          {sample && (
            <div className="space-y-2 text-sm">
              <p className="text-[var(--color-warn)]">Sample evidence is preselected. Start a fresh profile for your system.</p>
              <button type="button" className={secondary} onClick={() => {
                update({ target: profile.target });
                sampleButton.current?.focus();
              }}>
                Start fresh
              </button>
            </div>
          )}
          <CutoverProfile profile={profile} update={update} />
          <button type="submit" className={primary}>
            <ClipboardCheck aria-hidden="true" className="size-4" /> Generate dry run
          </button>
        </fieldset>
      </form>
      <div className="min-w-0 space-y-4">
        <section className={panel}>
          <h2 tabIndex={-1} ref={result} className={heading}>
            {sample ? "Sample · " : ""}{targetNames[profile.target]}
          </h2>
          <p role="status" className="mt-2 text-sm">
            {busy ? "Checking profile…" : book ? (book.ready
              ? "Profile checks passed. Verify each assumption before scheduling."
              : "Cutover blocked. Resolve the issues below and repeat the dry run.")
              : "Generate a dry run for preflight checks, a cutover window and rollback steps."}
          </p>
          {error && <p role="alert" className="mt-2 text-sm text-[var(--color-danger)]">{error}</p>}
          {book && (
            <>
              <dl className="my-4 grid gap-3 text-sm sm:grid-cols-3">
                <div><dt className={muted}>Method</dt><dd>{methodNames[book.method]}</dd></div>
                <div><dt className={muted}>Transfer</dt><dd>{book.estimate.transferMinutes} min</dd></div>
                <div><dt className={muted}>Write freeze</dt><dd>{book.estimate.freezeMinutes} min</dd></div>
              </dl>
              <p className={muted}>{book.estimate.assumptions}</p>
              <div className="mt-4 flex flex-wrap gap-2">
                <DownloadJson filename="playbook.json" value={book} label="Download playbook" />
                <DownloadJson filename="profile.json" value={book.profile} label="Download profile" />
              </div>
            </>
          )}
        </section>
        {book && <CutoverRunbook book={book} />}
      </div>
    </div>
  );
}
