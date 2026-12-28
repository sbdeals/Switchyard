/** Two tracks and the switch between them. */
export function Mark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" fill="none" strokeLinecap="round" strokeWidth="2.6" className={className} aria-hidden="true">
      <path d="M3 24h26" stroke="var(--color-brand)" />
      <path d="M3 17h9c5 0 6-9 12-9h5" stroke="currentColor" />
      <circle cx="12" cy="17" r="2.6" fill="var(--color-warn)" />
    </svg>
  );
}
