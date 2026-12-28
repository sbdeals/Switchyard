import type { Service } from "@/agent/lib/dokploy";
import type { PortWarning } from "@/agent/lib/port-conflicts";

export interface PortConflictProps {
  services: Service[];
  onSelectService: (id: string) => void;
}

export function PortConflictWarning({
  warnings,
  onSelectService,
}: {
  warnings: PortWarning[];
  onSelectService: (id: string) => void;
}) {
  if (warnings.length === 0) return null;

  return (
    <div role="status" className="space-y-1 rounded-lg border border-[var(--color-warn)]/30 bg-[var(--color-warn-soft)] p-3 text-xs text-[var(--color-warn)]">
      {warnings.map(({ port, protocol, conflicts, reserved }) => (
        <p key={`${port}/${protocol}`}>
          <span className="font-mono">{port}/{protocol}</span>{" "}
          {reserved && "is used on this computer by Switchyard or Dokploy. "}
          {conflicts.length > 0 && (
            <>
              {reserved ? "Also published by " : "is already published by "}
              {conflicts.map((service, index) => (
                <span key={service.serviceId}>
                  {index > 0 && ", "}
                  <a
                    href={`#service-${encodeURIComponent(service.serviceId)}`}
                    onClick={(event) => {
                      event.preventDefault();
                      onSelectService(service.serviceId);
                    }}
                    className="font-medium underline underline-offset-2 hover:text-[var(--color-fg)]"
                  >
                    {service.serviceName}
                  </a>
                </span>
              ))}.
            </>
          )}
        </p>
      ))}
      <p>
        {warnings.some((warning) => warning.conflicts.length > 0) && "The other service may be stopped. "}
        Choose Save anyway to keep this port despite the possible conflict.
      </p>
    </div>
  );
}
