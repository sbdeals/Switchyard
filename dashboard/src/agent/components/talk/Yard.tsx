"use client";

import Link from "next/link";
import { useLayoutEffect, useRef, useState } from "react";
import { CircleCheck, Globe, Lock, LockOpen, TriangleAlert } from "lucide-react";
import { serviceHref } from "@/agent/lib/deeplink";
import type { WorkspaceData } from "@/agent/lib/workspace-polling";
import type { Yard as YardData } from "@/agent/lib/watch-types";
import type { ServiceEdge } from "@/agent/lib/service-references";
import { ServiceIcon } from "@/agent/components/ServiceIcon";
import { resolveServiceIcon } from "@/agent/lib/service-icon";
import { resolveServiceLogo, useTemplateLogos } from "@/agent/lib/service-logo";
import { serviceAccent } from "@/agent/lib/service-meta";
import { cn } from "@/agent/lib/utils";
import { button } from "@/agent/components/shell/panel-ui";
import { useMinute } from "@/agent/components/shell/use-minute";
import { aboutProblem, ago } from "@/agent/components/shell/words";
import { railId } from "./Rails";
import { cardState, fences, meters, restOf, toneOf, type Tone } from "./yard-state";

const DOT: Record<Tone, string> = {
  ok: "bg-[var(--color-ok)]", busy: "bg-[var(--color-brand)] animate-pulse", bad: "bg-[var(--color-danger)]",
  off: "bg-[var(--color-idle)]", wait: "bg-[var(--color-warn-solid)]",
};
const TEXT: Record<Tone, string> = {
  ok: "text-[var(--color-fg-muted)]", busy: "text-[var(--color-fg-muted)]", off: "text-[var(--color-fg-muted)]",
  bad: "text-[var(--color-danger)]", wait: "text-[var(--color-warn)]",
};

/** Everything that runs here: a fence around each project, a card for each app, and a track where one uses another. */
export function Yard({ workspace, yard, name, workingOn, waitingFor, onAsk, onOpen }: {
  workspace: WorkspaceData;
  yard: YardData | null;
  name: string;
  workingOn: readonly string[];
  waitingFor: readonly string[];
  onAsk: (text: string) => void;
  onOpen: (conversation: string) => void;
}) {
  const { services, projects, graph } = workspace;
  const logos = useTemplateLogos();
  const area = useRef<HTMLDivElement>(null);
  const groups = fences(projects, services, yard?.walled ?? []);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <Troubles yard={yard} name={name} onAsk={onAsk} onOpen={onOpen} />
        <div ref={area} className="relative grid gap-9 px-5 pb-8 pt-7 xl:px-7">
          <Tracks area={area} edges={graph.edges} layout={groups.map((group) => group.services.map((service) => service.id).join()).join("|")} />
          {groups.map((group) => (
            <section key={group.id} aria-label={group.name} className="relative rounded-[20px] border-[1.5px] border-dashed border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)]/50 px-4 pb-5 pt-6">
              <h3
                className="display absolute -top-[11px] left-4 flex items-center gap-1.5 bg-[var(--color-yard)] px-2 text-[15px] text-[var(--color-fg-muted)]"
                title={group.walled ? "A wall around this project: apps in other projects can't reach these" : "No wall: apps in other projects can reach these"}
              >
                {group.walled ? <Lock className="size-3" aria-hidden="true" /> : <LockOpen className="size-3 opacity-60" aria-hidden="true" />}
                {group.name}
                <span className="sr-only">{group.walled ? "(walled off)" : "(no wall around it)"}</span>
              </h3>
              <ul className="grid grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] gap-x-9 gap-y-5">
                {group.services.map((service) => {
                  const working = workingOn.includes(service.id);
                  const waiting = waitingFor.includes(service.id);
                  const state = cardState(service, yard, { working, waiting, name });
                  return (
                    <li key={service.id}>
                      <Link
                        id={railId(service.id)}
                        href={serviceHref(service.id)}
                        className={cn(
                          "relative z-[2] flex h-full items-center gap-2.5 rounded-[14px] border bg-[var(--color-surface)] px-3 py-2.5 transition-[border-color,box-shadow,background-color] duration-300 hover:bg-[var(--color-surface-hover)]",
                          waiting ? "border-[var(--color-warn-solid)] shadow-[0_0_0_1px_var(--color-warn-solid),0_14px_44px_-16px_var(--color-warn-solid)]"
                            : working ? "border-[var(--color-brand)] shadow-[0_0_0_1px_var(--color-brand),0_14px_44px_-14px_var(--color-brand)]"
                              : state.tone === "bad" ? "border-[var(--color-danger)]/70 shadow-[0_14px_40px_-26px_var(--color-danger)]"
                                : state.tone === "wait" ? "border-[var(--color-warn-solid)]/70" : "border-[var(--color-border-strong)]",
                        )}
                      >
                        <ServiceIcon icon={resolveServiceIcon(service)} logo={resolveServiceLogo(service, logos)} logoLabel={service.name} accent={serviceAccent(service)} size="size-8" />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[13.5px] font-semibold leading-tight">{service.name}</span>
                          <span className={cn("mt-0.5 line-clamp-2 text-[11.5px] leading-snug", TEXT[state.tone])}>{state.line}</span>
                          {state.who && (
                            <span className="flex items-center gap-1 text-[11.5px] leading-snug text-[var(--color-fg-subtle)]">
                              {state.everyone && <Globe className="size-3 shrink-0" aria-hidden="true" />}<span className="truncate">{state.who}</span>
                            </span>
                          )}
                        </span>
                        <span className={cn("size-2 shrink-0 rounded-full", DOT[state.tone])} aria-hidden="true" />
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
          {groups.length === 0 && (
            <div className="rounded-[20px] border-[1.5px] border-dashed border-[var(--color-border-strong)] px-6 py-12 text-center">
              <p className="display text-2xl">An empty yard</p>
              <p className="mx-auto mt-2 max-w-sm text-sm text-[var(--color-fg-muted)]">
                What you put online shows up here. Tell {name} what you need, or start with a ready-made <Link href="/agent/kits" className="text-[var(--color-brand)] underline underline-offset-[3px]">kit</Link>.
              </p>
            </div>
          )}
        </div>
      </div>
      <Machine yard={yard} />
    </div>
  );
}

const SHOWN = 3;
const TROUBLE = {
  ok: "border-[var(--color-ok)]/40 bg-[linear-gradient(var(--color-ok-soft),var(--color-ok-soft))]",
  wait: "border-[var(--color-warn-solid)]/50 bg-[linear-gradient(var(--color-warn-soft),var(--color-warn-soft))]",
  bad: "border-[var(--color-danger)]/50 bg-[linear-gradient(var(--color-danger-soft),var(--color-danger-soft))]",
};

/** What is wrong right now, above everything else. */
function Troubles({ yard, name, onAsk, onOpen }: { yard: YardData | null; name: string; onAsk: (text: string) => void; onOpen: (conversation: string) => void }) {
  const now = useMinute();
  const problems = yard?.problems ?? [];
  return (
    <div aria-live="polite">
      {problems.length > 0 && (
        <section aria-label="What is wrong" className="px-5 pt-5 xl:px-7">
          <ul className="grid gap-2">
            {problems.slice(0, SHOWN).map((problem) => {
              const { openedAt, conversationId } = problem;
              const { title, detail } = aboutProblem(problem);
              const tone = toneOf(problem, yard);
              const Icon = tone === "ok" ? CircleCheck : TriangleAlert;
              return (
                <li key={problem.id} className={cn("rounded-[14px] border bg-[var(--color-yard)] px-3.5 pb-3 pt-3 transition-colors duration-700", TROUBLE[tone])}>
                  <p className="flex items-start gap-2 text-sm font-semibold leading-snug">
                    <Icon className={cn("mt-0.5 size-4 shrink-0", tone === "ok" ? "text-[var(--color-ok)]" : TEXT[tone])} aria-hidden="true" />
                    <span className="min-w-0 flex-1 break-words">{title}</span>
                    <span className="shrink-0 pt-px text-xs font-normal text-[var(--color-fg-muted)]">{ago(openedAt, now || openedAt)}</span>
                  </p>
                  <p className="mt-1 break-words pl-6 text-[13px] leading-relaxed text-[var(--color-fg-muted)]">{detail}</p>
                  <button type="button" onClick={() => (conversationId ? onOpen(conversationId) : onAsk(`${title}. What can we do?`))} className={cn(button.plain, "ml-6 mt-2 py-1.5")}>
                    {conversationId ? "Look at the conversation" : `Ask ${name} about it`}
                  </button>
                </li>
              );
            })}
          </ul>
          {problems.length > SHOWN && (
            <p className="mt-2 text-[13px]"><Link href="/agent/activity" className="text-[var(--color-brand)] underline underline-offset-[3px]">{problems.length - SHOWN} more</Link></p>
          )}
        </section>
      )}
    </div>
  );
}

const BAR = { ok: "var(--color-brand)", wait: "var(--color-warn-solid)", bad: "var(--color-danger)" };

/** This computer, on two lines. */
function Machine({ yard }: { yard: YardData | null }) {
  if (!yard) return null;
  const all = meters(yard);
  return (
    <section aria-label="This computer" className="shrink-0 border-t border-[var(--color-rule)] bg-[var(--color-yard)] px-5 pb-2.5 pt-3 text-[11.5px] xl:px-7">
      <dl className={cn("grid gap-x-5 gap-y-2.5", all.length > 3 ? "grid-cols-2 sm:grid-cols-4" : "grid-cols-3")}>
        {all.map(({ label, value, share, tone }) => (
          <div key={label} className="min-w-0">
            <div className={cn("flex items-baseline justify-between gap-x-2", all.length <= 3 && "max-sm:flex-col")}>
              <dt className="text-[var(--color-fg-subtle)]">{label}</dt>
              <dd className={cn("max-w-full truncate tabular-nums", TEXT[tone])}>{value}</dd>
            </div>
            <div className="mt-1.5 h-[3px] overflow-hidden rounded-full bg-[var(--color-surface-hover)]" aria-hidden="true">
              {share !== null && <div className="h-full rounded-full transition-[width] duration-700" style={{ width: `${Math.min(100, Math.max(2, share * 100))}%`, background: BAR[tone] }} />}
            </div>
          </div>
        ))}
      </dl>
      <p className="mt-2 text-[var(--color-fg-subtle)]">{restOf(yard.machine)}</p>
    </section>
  );
}

/** Thin double rails between apps that use each other. */
function Tracks({ area, edges, layout }: { area: React.RefObject<HTMLDivElement | null>; edges: readonly ServiceEdge[]; layout: string }) {
  const [paths, setPaths] = useState<string[]>([]);
  const key = edges.map((edge) => `${edge.source}>${edge.target}`).join();
  useLayoutEffect(() => {
    const element = area.current;
    if (!element) return;
    const measure = () => {
      const origin = element.getBoundingClientRect();
      const place = (id: string) => {
        const rect = document.getElementById(railId(id))?.getBoundingClientRect();
        return rect && { left: rect.left - origin.left, right: rect.right - origin.left, top: rect.top - origin.top, bottom: rect.bottom - origin.top, x: (rect.left + rect.right) / 2 - origin.left, y: (rect.top + rect.bottom) / 2 - origin.top };
      };
      setPaths(key.split(",").filter(Boolean).flatMap((edge) => {
        const [a, b] = edge.split(">").map(place);
        if (!a || !b) return [];
        const curve = (sx: number, sy: number, c1: string, c2: string, ex: number, ey: number) => `M${sx} ${sy}C${c1} ${c2} ${ex} ${ey}`;
        if (Math.abs(a.y - b.y) < 8) {
          const [left, right] = a.x < b.x ? [a, b] : [b, a];
          return [-1.8, 1.8].map((o) => `M${left.right} ${left.y + o}H${right.left}`);
        }
        const [top, bottom] = a.y < b.y ? [a, b] : [b, a];
        const bend = (bottom.top - top.bottom) / 2;
        return [-1.8, 1.8].map((o) => curve(top.x + o, top.bottom, `${top.x + o} ${top.bottom + bend}`, `${bottom.x + o} ${bottom.top - bend}`, bottom.x + o, bottom.top));
      }));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, [area, key, layout]);
  return (
    <svg aria-hidden="true" className="pointer-events-none absolute inset-0 z-[1] size-full overflow-visible">
      {paths.map((path, i) => <path key={i} d={path} fill="none" stroke="var(--color-border-strong)" strokeWidth="1.2" />)}
    </svg>
  );
}
