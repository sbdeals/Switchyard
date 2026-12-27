import type { ServiceRuntime } from "@/lib/dokploy";
import { resolveServiceDisplay, type ServiceStatusContext } from "@/lib/service-meta";

/**
 * Status pill: engine truth when `runtime` is provided (what's actually
 * running), deploy lifecycle otherwise. Text + dot, never color alone.
 */
export function StatusBadge({ status, runtime, service }: { status: string; runtime?: ServiceRuntime; service?: ServiceStatusContext }) {
  const meta = resolveServiceDisplay(status, runtime, service);
  return (
    <span
      key={meta.label}
      className="sy-status inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium"
      style={{ backgroundColor: meta.soft, color: meta.color }}
    >
      <span
        aria-hidden="true"
        className={`size-1.5 rounded-full ${meta.pulse ? "sy-pulse" : ""}`}
        style={{ backgroundColor: meta.color }}
      />
      {meta.label}
      {meta.detail ? <span className="font-normal">&middot; {meta.detail}</span> : null}
    </span>
  );
}
