import { control, muted } from "@/components/planner-ui";
import {
  extensions, methods, poolers, targets, type PlaybookProfile,
} from "@/lib/migrations/playbook-types";

export const targetNames = {
  "postgres-to-supabase": "Postgres → Self-hosted Supabase",
  "postgres-to-postgres": "Postgres → Postgres",
  app: "Application → Blue-green",
};

export const methodNames = {
  auto: "Choose from preflight checks",
  logical: "Logical replication",
  dump: "pg_dump and pg_restore",
  "blue-green": "Blue-green deployment",
};

const poolerNames = { direct: "Direct connection", pgbouncer: "PgBouncer", supavisor: "Supavisor" };
const numberFields = {
  sourceMajor: ["Source major", 14, 99],
  targetMajor: ["Target major", 14, 99],
  sizeGiB: ["Database size (GiB)", 1, 1048576],
  throughputMiBps: ["Transfer rate (MiB/s)", 1, 65536],
  maxFreezeMinutes: ["Maximum write freeze (minutes)", 1, 10080],
} as const;

const checkbox = "size-4 shrink-0 accent-[var(--color-brand-strong)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand)]";
const field = "flex min-w-0 flex-col gap-1.5 text-sm";

export function CutoverProfile({ profile, update }: {
  profile: PlaybookProfile;
  update: (patch: Partial<PlaybookProfile>) => void;
}) {
  const app = profile.target === "app";

  function numeric(key: keyof typeof numberFields) {
    const [label, min, max] = numberFields[key];
    return (
      <label className={field}>
        {label}
        <input
          className={control} type="number" required min={min} max={max} step={1}
          value={Number.isFinite(profile[key]) ? profile[key] : ""}
          onChange={(e) => update({ [key]: e.target.valueAsNumber })}
        />
      </label>
    );
  }

  function confirmation(
    key: "schemaReady" | "rolesReady" | "logicalEnabled" | "replicaIdentityReady" | "rlsReady" | "bucketsReady" | "poolerTested",
    label: string,
  ) {
    return (
      <label className="flex min-h-9 cursor-pointer items-center gap-2 py-1 text-sm">
        <input type="checkbox" className={checkbox} checked={profile[key]} onChange={(e) => update({ [key]: e.target.checked })} />
        {label}
      </label>
    );
  }

  return (
    <>
      <label className={field}>
        Migration target
        <select className={control} value={profile.target}
          onChange={(e) => update({ target: e.target.value as PlaybookProfile["target"] })}>
          {targets.map((value) => <option key={value} value={value}>{targetNames[value]}</option>)}
        </select>
      </label>
      {numeric("maxFreezeMinutes")}
      {!app && (
        <>
          <label className={field}>
            Transfer method
            <select className={control} value={profile.method}
              onChange={(e) => update({ method: e.target.value as PlaybookProfile["method"] })}>
              {methods.map((value) => <option key={value} value={value}>{methodNames[value]}</option>)}
            </select>
          </label>
          <div className="grid min-w-0 grid-cols-2 gap-3">
            {numeric("sourceMajor")}
            {numeric("targetMajor")}
            {numeric("sizeGiB")}
            {numeric("throughputMiBps")}
          </div>
          <label className={field}>
            Target connection
            <select className={control} value={profile.pooler}
              onChange={(e) => update({ pooler: e.target.value as PlaybookProfile["pooler"] })}>
              {poolers.map((value) => <option key={value} value={value}>{poolerNames[value]}</option>)}
            </select>
          </label>
          <details className="rounded-lg border border-[var(--color-border-strong)] px-3 text-sm">
            <summary className="cursor-pointer py-3 font-medium">
              Extensions · {profile.extensions.length} required
            </summary>
            <p className={muted}>Mark what the source uses and what the target supports.</p>
            <table className="my-2 w-full text-left text-xs">
              <caption className="sr-only">Postgres extension compatibility</caption>
              <thead>
                <tr>
                  <th scope="col">Extension</th>
                  <th scope="col" className="text-center">Source</th>
                  <th scope="col" className="text-center">Target</th>
                </tr>
              </thead>
              <tbody>
                {extensions.map((ext) => (
                  <tr key={ext}>
                    <th scope="row" className="break-all font-mono font-normal">{ext === "vector" ? "pgvector" : ext}</th>
                    {(["extensions", "availableExtensions"] as const).map((key) => (
                      <td key={key}>
                        <label className="flex min-h-9 cursor-pointer items-center justify-center">
                          <span className="sr-only">{key === "extensions" ? "Required on source" : "Available on target"} · {ext}</span>
                          <input type="checkbox" className={checkbox} checked={profile[key].includes(ext)}
                            onChange={(e) => update({ [key]: e.target.checked
                              ? [...profile[key], ext]
                              : profile[key].filter((value) => value !== ext) })} />
                        </label>
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        </>
      )}
      <fieldset className="min-w-0">
        <legend className="mb-1 text-sm font-medium">Preflight evidence</legend>
        <p className={muted}>Check only what you have verified during rehearsal.</p>
        {confirmation("schemaReady", app ? "Schema works with both app versions" : "Schema compatibility reviewed")}
        {confirmation("rolesReady", app ? "Service identity tested" : "Roles and privileges reviewed")}
        {!app && (
          <>
            {confirmation("logicalEnabled", "Logical replication enabled")}
            {confirmation("replicaIdentityReady", "Replica identities verified")}
            {confirmation("rlsReady", "Row-level security policies tested")}
            {confirmation("bucketsReady", "Storage buckets checked or unused")}
            {profile.pooler !== "direct" && confirmation("poolerTested", "Connection pool tested")}
          </>
        )}
      </fieldset>
    </>
  );
}
