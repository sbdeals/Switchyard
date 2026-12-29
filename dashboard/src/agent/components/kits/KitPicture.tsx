import type { KitId } from "@/agent/lib/kits/catalogue";
import { cn } from "@/agent/lib/utils";

/** A small drawing of what the kit is for. The light goes on when it is there. */
export function KitPicture({ kit, lit, className }: { kit: KitId; lit: boolean; className?: string }) {
  const glow = lit ? "var(--color-brand)" : "none";
  return (
    <svg
      viewBox="0 0 112 80" aria-hidden="true" fill="none" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"
      className={cn("stroke-[var(--color-fg-subtle)] transition-colors", className)}
    >
      {kit === "home" ? (
        <>
          {lit && <path d="M79 30 69 73h34L93 30Z" fill="var(--color-brand)" fillOpacity=".16" stroke="none" />}
          <path d="M4 73h104M12 73V62h46v11M35 62v-6M26 56h18" />
          <rect x="12" y="20" width="46" height="31" rx="3" stroke={lit ? "var(--color-brand)" : undefined} />
          <path d="m31 30 10 5.500-10 5.500Z" fill={glow} stroke={lit ? "var(--color-brand)" : undefined} />
          <path d="M86 73V30M79 73h14" />
          <path d="M76 30l5-16h10l5 16Z" fill={glow} stroke={lit ? "var(--color-brand)" : undefined} />
        </>
      ) : (
        <>
          <path d="m30 20-9 3.500a3 3 0 0 0-1.700 3.900l15 37.600" />
          <path d="m82 20 9 3.500a3 3 0 0 1 1.700 3.900l-7 17.600" />
          <path d="M33 9h32l14 14v45a3 3 0 0 1-3 3H36a3 3 0 0 1-3-3Z" fill="var(--color-surface)" />
          <path d="M65 9v11a3 3 0 0 0 3 3h11M42 33h20M42 57h12" />
          {lit && <rect x="40" y="40" width="32" height="9" rx="2.500" fill="var(--color-brand)" fillOpacity=".22" stroke="none" />}
          <path d="M42 45h28" stroke={lit ? "var(--color-brand)" : undefined} />
          <circle cx="80" cy="57" r="9.500" fill="var(--color-surface)" stroke={lit ? "var(--color-brand)" : undefined} />
          <path d="m87 64 8 8" stroke={lit ? "var(--color-brand)" : undefined} />
        </>
      )}
    </svg>
  );
}
