"use client";

import { useEffect, useRef } from "react";
import Link from "next/link";
import { Activity, ChevronDown, Settings } from "lucide-react";
import { useTheme } from "@/components/ThemeProvider";
import { sections, workspaceTools } from "@/lib/platform/commands";
import { destinations, healthPaths, primaryPaths, type PlatformPath } from "./destinations";
import { DensitySwitch, useDensity } from "./Density";
import { CommandPalette, type Command } from "./CommandPalette";

type Props = {
  path: PlatformPath;
  navigate?: (action: () => void) => void;
  workspaceCommands?: () => Command[];
};

const linkClass = "inline-flex min-h-10 items-center gap-2 rounded-lg px-2.5 text-sm font-medium text-fg-muted hover:bg-surface-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet aria-[current=page]:bg-surface-hover aria-[current=page]:text-fg";
const viewSettings = "/agent/settings#view";

// A bare "/" opens the preferred view. Explicit Workspace links stay in the legacy UI.
function platformHref(path: string) {
  return path === "/" ? "/?workspace=1" : path;
}

// Keep a full document navigation for drafts protected by beforeunload on tool
// pages, and let the workspace resolve dirty forms first.
export function visitPlatform(href: PlatformPath | "/login" | typeof viewSettings | `/?tool=${string}` | `${PlatformPath}#${string}`, navigate?: Props["navigate"]) {
  const open = () => window.location.assign(platformHref(href));
  if (navigate) navigate(open);
  else open();
}

function HealthLinks({ active, children }: { active: boolean; children: React.ReactNode }) {
  const menu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const outside = (event: Event) => {
      if (menu.current && !menu.current.contains(event.target as Node)) menu.current.open = false;
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, []);
  return (
    <details ref={menu} className="group relative max-lg:hidden" onKeyDown={event => {
      if (event.key === "Escape" && menu.current?.open) {
        event.preventDefault();
        menu.current.open = false;
        menu.current.querySelector("summary")?.focus();
      }
    }}>
      <summary className={linkClass + " cursor-pointer list-none [&::-webkit-details-marker]:hidden" + (active ? " bg-surface-hover text-fg!" : "")}>
        <Activity aria-hidden className="size-4" /> Health &amp; Backups
        <ChevronDown aria-hidden className="size-3.5 group-open:rotate-180" />
      </summary>
      <div className="sy-enter absolute left-0 z-40 mt-1 grid w-48 rounded-xl border border-border-strong bg-bg-elevated p-1.5 shadow-xl max-sm:left-auto max-sm:right-0">
        {children}
      </div>
    </details>
  );
}

function NavTools({ path, navigate, workspaceCommands }: Props) {
  const { mode, setMode } = useDensity();
  const { setPreference } = useTheme();
  const commands = (): Command[] => [
    ...[...primaryPaths, ...healthPaths].map(href => ({
      id: "route:" + href, label: destinations[href].label, group: "Pages", keywords: href + " " + destinations[href].title,
      run: () => {
        if (href !== path) visitPlatform(href, navigate);
        else document.getElementById(path === "/" ? "workspace-main" : "platform-main")?.focus();
      },
    })),
    ...(workspaceCommands?.() ?? workspaceTools.map(([id, label, hint]) => ({
      id, label, hint, group: "Workspace", keywords: id, run: () => visitPlatform(`/?tool=${id}`, navigate),
    }))),
    ...sections.map(([href, id, label, hint]) => ({
      id: "section:" + id, label, hint, group: destinations[href].label, keywords: href + " " + id,
      run: () => {
        if (href !== path) visitPlatform(`${href}#${id}`, navigate);
        else if (location.hash === "#" + id) window.dispatchEvent(new HashChangeEvent("hashchange"));
        else location.hash = id;
      },
    })),
    { id: "view", group: "Display", label: "View settings", keywords: "Agent Simple Pro default",
      run: () => visitPlatform(viewSettings, navigate) },
    { id: "density", group: "Display", label: mode === "pro" ? "Switch to Simple" : "Switch to Pro",
      keywords: "density advanced", run: () => setMode(mode === "pro" ? "simple" : "pro") },
    ...(["light", "dark", "system"] as const).map(theme => ({
      id: "theme:" + theme, group: "Display", label: "Use " + theme + " theme", run: () => setPreference(theme),
    })),
    { id: "login", group: "Account", label: "Sign in", keywords: "/login", run: () => visitPlatform("/login", navigate) },
    { id: "logout", group: "Account", label: "Go to Sign out", keywords: "logout",
      run: () => document.getElementById("account-sign-out")?.focus() },
  ];
  return (
    <div className="ml-auto flex flex-wrap items-center gap-2">
      <div className="max-sm:absolute max-sm:left-[max(1rem,env(safe-area-inset-left))] max-sm:top-[max(1rem,env(safe-area-inset-top))]">
        <DensitySwitch />
      </div>
      <Link href={viewSettings} prefetch={false} className={linkClass + " min-w-10 justify-center"} title="View settings"
        onNavigate={event => {
          event.preventDefault();
          visitPlatform(viewSettings, navigate);
        }}>
        <Settings aria-hidden className="size-4" /><span className="max-[430px]:sr-only">View settings</span>
      </Link>
      <CommandPalette commands={commands} />
    </div>
  );
}

export function PlatformNav({ path, navigate, workspaceCommands }: Props) {
  function link(href: PlatformPath) {
    const { label, icon: Icon } = destinations[href];
    return (
      <Link key={href} href={platformHref(href)} prefetch={false} aria-current={path === href ? "page" : undefined}
        onNavigate={event => {
          event.preventDefault();
          if (path !== href) visitPlatform(href, navigate);
        }}
        className={linkClass + (href === "/ops" || href === "/backups" ? "" : " max-lg:hidden")}>
        <Icon aria-hidden className="size-4" />{label}
      </Link>
    );
  }
  const items = [
    ...primaryPaths.map(link),
    <HealthLinks key="health" active={path === "/ops" || path === "/backups"}>{healthPaths.map(link)}</HealthLinks>,
    <select key="compact" aria-label="Go to page" value={path}
      className="min-h-10 min-w-0 max-w-48 flex-1 rounded-lg border border-border-strong bg-surface px-2 text-sm font-medium lg:hidden"
      onChange={event => {
        const next = [...primaryPaths, ...healthPaths].find(href => href === event.target.value);
        if (next && next !== path) visitPlatform(next, navigate);
      }}>
      {primaryPaths.map(href => <option key={href} value={href}>{destinations[href].label}</option>)}
      <optgroup label="Health &amp; Backups">
        {healthPaths.map(href => <option key={href} value={href}>{destinations[href].label}</option>)}
      </optgroup>
    </select>,
    <NavTools key="tools" path={path} navigate={navigate} workspaceCommands={workspaceCommands} />,
  ];
  return (
    <nav aria-label="Switchyard" className="mb-5 flex flex-wrap items-center gap-1 border-b border-border-strong pb-3 sm:pr-52">
      {items}
    </nav>
  );
}
