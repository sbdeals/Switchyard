import { ArrowRightLeft, History } from "lucide-react";
import { useId } from "react";
import type { AgentDriverId, AgentDriverSpec, AgentSession, DriverAvailability } from "@/lib/agent-runtime/types";

export type DriverOption = AgentDriverSpec & DriverAvailability;

export function DriverPicker({ drivers, driverId, session, disabled, onChange, onHandoff }: {
  drivers: DriverOption[];
  driverId: AgentDriverId;
  session: AgentSession | null;
  disabled: boolean;
  onChange: (id: AgentDriverId) => void;
  onHandoff: () => void;
}) {
  const notice = useId();
  const driver = drivers.find((item) => item.id === driverId);
  const history = session?.handoffs ?? [];
  const name = (id: AgentDriverId) => drivers.find((item) => item.id === id)?.name ?? "Former connection";
  return (
    <div className="space-y-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="Agent driver"
          aria-describedby={notice}
          value={driverId}
          onChange={(event) => onChange(event.target.value as AgentDriverId)}
          disabled={disabled}
          className="min-w-0 flex-1 rounded-lg border border-[var(--color-border-control)] bg-[var(--color-surface)] px-2 py-2 font-medium"
        >
          {!driver && <option value={driverId}>Former connection · Built-in analyzer</option>}
          {drivers.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
        {driver && (
          <span className="rounded-full bg-[var(--color-brand-soft)] px-2 py-1 text-[var(--color-brand)] capitalize">
            {driver.authMode}
          </span>
        )}
        {session && (
          <button
            type="button"
            onClick={onHandoff}
            disabled={disabled || driverId === session.activeDriver}
            className="inline-flex items-center gap-2 rounded-lg border border-[var(--color-border-strong)] px-3 py-2 font-medium hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
          >
            <ArrowRightLeft aria-hidden className="size-3.5" /> Switch Driver
          </button>
        )}
      </div>
      {driver && (
        <p className="text-[var(--color-fg-muted)]">
          {driver.authDescription} · {driver.detail}
        </p>
      )}
      <p id={notice} className="text-[var(--color-fg-muted)]">
        {driverId === "builtin" ? "The built-in analyzer checks this project without a model."
          : "Each turn may send your redacted question, project metadata and session summaries to the active driver."}{" "}
        <a href="/devices#ai" className="underline underline-offset-2">AI settings</a>
      </p>
      {session && driverId !== session.activeDriver && (
        <p role="status" className="text-[var(--color-warn)]">
          {name(session.activeDriver)} is active. Switch drivers to continue this session with {name(driverId)}.
        </p>
      )}
      {history.length > 0 && (
        <details>
          <summary tabIndex={0} className="inline-flex cursor-pointer list-none items-center gap-1.5 rounded-full bg-[var(--color-surface-hover)] px-2 py-1">
            <History aria-hidden className="size-3.5" /> {history.length} {history.length === 1 ? "handoff" : "handoffs"}
          </summary>
          <ol aria-label="Driver handoffs" className="mt-2 space-y-1 text-[var(--color-fg-muted)]">
            {history.map((packet) => (
              <li key={packet.digest}>
                {name(packet.fromDriver)} → {name(packet.toDriver)} · <time dateTime={packet.createdAt}>{new Date(packet.createdAt).toLocaleString()}</time>
              </li>
            ))}
          </ol>
        </details>
      )}
    </div>
  );
}
