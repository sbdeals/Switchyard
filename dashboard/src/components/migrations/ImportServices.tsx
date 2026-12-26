import { heading, muted, panel } from "@/components/planner-ui";
import type { MigrationPlan } from "@/lib/migrations/import-types";

function Detail({ label, value }: { label: string; value: string | null }) {
  return (
    <div className="grid grid-cols-[6rem_minmax(0,1fr)] gap-2">
      <dt className={muted}>{label}</dt>
      <dd className="font-mono text-sm">{value ?? "Unspecified"}</dd>
    </div>
  );
}

export function ServiceMappingList({ plan }: { plan: MigrationPlan }) {
  return (
    <div className="space-y-4">
      <section className={panel} aria-label="Service mapping">
        <h3 className={heading}>Service mapping ({plan.services.length})</h3>
        <ul role="list" className="mt-3 grid gap-3 [overflow-wrap:anywhere] lg:grid-cols-2">
          {plan.services.map((service) => (
            <li key={service.name} className="min-w-0 rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] p-4">
              <div className="mb-3 flex flex-wrap items-center gap-2">
                <h4 className="font-semibold">{service.name}</h4>
                <span className="rounded-md bg-[var(--color-violet-soft)] px-2 py-1 text-xs font-medium text-[var(--color-violet)]">
                  {service.role}
                </span>
                <span className={muted}>{service.replicas} {service.replicas === 1 ? "replica" : "replicas"}</span>
              </div>
              <dl className="space-y-1.5">
                <Detail label="Builder" value={service.builder} />
                {service.dockerfile && <Detail label="Dockerfile" value={service.dockerfile} />}
                {service.buildCommand && <Detail label="Build" value={service.buildCommand} />}
                {service.startCommand && <Detail label="Start" value={service.startCommand} />}
                {(service.role === "web" || service.ports.length > 0) && (
                  <Detail label="Ports" value={service.ports.join(", ") || null} />
                )}
                {(service.role === "web" || service.healthcheck) && <Detail label="Health check" value={service.healthcheck} />}
                {(service.role === "cron" || service.schedule) && <Detail label="Schedule" value={service.schedule} />}
              </dl>
            </li>
          ))}
        </ul>
      </section>

      <section className={panel} aria-label="Persistent storage">
        <h3 className={heading}>Persistent storage ({plan.volumes.length})</h3>
        {plan.volumes.length === 0 ? (
          <p className={muted}>No volumes detected. Check for data stored outside the configuration.</p>
        ) : (
          <ul role="list" className="mt-2 divide-y divide-[var(--color-border-strong)] [overflow-wrap:anywhere]">
            {plan.volumes.map((volume, index) => (
              <li key={index} className="py-3">
                <h4 className="mb-2 font-semibold">{volume.service}</h4>
                <dl className="grid gap-1.5 sm:grid-cols-2">
                  <Detail label="Type" value={volume.kind} />
                  <Detail label="Volume" value={volume.name} />
                  <Detail label="Mount path" value={volume.mountPath} />
                  <Detail label="Capacity" value={volume.sizeGB === null ? null : `${volume.sizeGB} GB`} />
                </dl>
                {volume.kind === "bind" && (
                  <p className="mt-2 text-sm text-[var(--color-warn)]">Copy host data to the target and verify ownership before cutover.</p>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
