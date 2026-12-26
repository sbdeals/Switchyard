import Link from "next/link";
import { Boxes, Network, Route } from "lucide-react";

const destinations = [
  { href: "/", label: "Services", Icon: Boxes },
  { href: "/fleet", label: "Fleet", Icon: Network },
  { href: "/migrations", label: "Migrations", Icon: Route },
] as const;

export function DashboardNav({ current, navigate }: {
  current: typeof destinations[number]["href"];
  navigate?: (action: () => void) => void;
}) {
  return (
    <nav aria-label="Dashboard" className="mb-6 flex flex-wrap gap-1 sm:mr-44">
      {destinations.map(({ href, label, Icon }) => (
        <Link
          key={href}
          href={href}
          prefetch={false}
          aria-current={current === href ? "page" : undefined}
          onNavigate={navigate ? (event) => {
            event.preventDefault();
            // Give any open service editor a chance to keep unsaved changes.
            if (current !== href) navigate(() => window.location.assign(href));
          } : undefined}
          className="inline-flex min-h-10 items-center gap-1.5 rounded-lg px-2 text-sm font-medium text-[var(--color-fg-muted)] hover:bg-[var(--color-surface-hover)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand)] aria-[current=page]:bg-[var(--color-brand-soft)] aria-[current=page]:text-[var(--color-fg)] sm:px-3"
        >
          <Icon aria-hidden="true" className="size-4 max-[380px]:hidden" />
          {label}
        </Link>
      ))}
    </nav>
  );
}
