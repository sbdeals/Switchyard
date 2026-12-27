import { KeyRound } from "lucide-react";
import type { Rotation, RotationAction, RotationInput } from "@/lib/dr-backups/types";

const stages = [
  ["generated", "Key generated"],
  ["dual-key", "Both keys accepted"],
  ["verified", "New key verified"],
  ["cutover", "New key in use"],
  ["revoked", "Old key revoked"],
] as const;

const next: Record<Rotation["stage"], { action: RotationAction; label: string; confirm?: string }> = {
  generated: { action: "dual-key", label: "Accept both keys" },
  "dual-key": { action: "verify", label: "Verify new key" },
  verified: { action: "cutover", label: "Switch to new key", confirm: "Start signing with the new key?" },
  cutover: { action: "revoke", label: "Revoke old key", confirm: "Permanently revoke the old key? Signatures using that key will stop working." },
  revoked: { action: "generate", label: "Start another rotation" },
};

export function Rotations({ rotations, advance }: {
  rotations: Rotation[]; advance: (input: RotationInput) => Promise<boolean>;
}) {
  return (
    <section aria-labelledby="rotation-title" className="sy-card space-y-4">
      <h2 id="rotation-title" className="flex items-center gap-2 text-lg font-semibold">
        <KeyRound aria-hidden="true" size={19} /> Secret rotation
      </h2>
      <p className="sy-muted">Rotate signing keys managed by Switchyard. External credentials stay unchanged. Enter only the key name. The server keeps both key values private.</p>
      <form className="flex flex-wrap items-end gap-2" onSubmit={async (e) => {
        e.preventDefault();
        const form = e.currentTarget;
        const name = String(new FormData(form).get("name"));
        if (await advance({ name, action: "generate" })) form.reset();
      }}>
        <label className="min-w-0 grow">
          <span className="sy-label">Key name</span>
          <input className="sy-field font-mono" name="name" placeholder="BACKUP_SIGNING" autoComplete="off" spellCheck={false}
            pattern="[A-Z][A-Z0-9_]{1,63}" title="Start with an uppercase letter. Use 2 to 64 uppercase letters, numbers or underscores." required />
        </label>
        <button className="sy-primary" type="submit">Generate key</button>
      </form>
      {rotations.length === 0 && <p className="sy-muted">Generate a replacement, accept both keys, verify, switch and revoke the old key.</p>}
      {rotations.map(({ name, activeVersion, stage, updatedAt }) => {
        const index = stages.findIndex(([id]) => id === stage);
        const step = next[stage];
        return (
          <article className="space-y-3 border-t border-[var(--color-border-strong)] pt-4" key={name}>
            <h3 className="break-all font-medium">{name} · Active version {activeVersion}</h3>
            <p className="sy-muted text-xs">Updated <time dateTime={updatedAt}>{updatedAt}</time></p>
            <ol className="space-y-2" aria-label={`${name} rotation stages`}>
              {stages.map(([id, label], i) => (
                <li key={id} className="flex items-center gap-2" aria-current={id === stage ? "step" : undefined}>
                  <span className="inline-grid size-6 place-content-center rounded-full border border-[var(--color-border-control)] text-xs">{i + 1}</span>
                  {label}
                  <span className={i <= index ? "text-[var(--color-ok)]" : "sy-muted"}>{i <= index ? "Done" : "Pending"}</span>
                </li>
              ))}
            </ol>
            <button type="button" className="sy-button" aria-label={`${step.label} for ${name}`} onClick={() => {
              if (!step.confirm || window.confirm(`${name}. ${step.confirm}`)) void advance({ name, action: step.action });
            }}>{step.label}</button>
          </article>
        );
      })}
    </section>
  );
}
