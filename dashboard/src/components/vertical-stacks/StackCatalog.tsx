"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowRight, Blocks, ChartLine, Check, ChevronDown, Cloud, Cpu, GitBranch, House, Landmark,
  Layers, Network, Scale, Search, ShieldCheck, ShoppingBag, Stethoscope, Utensils,
} from "lucide-react";
import { AiPlanner } from "@/components/AiPlanner";
import { ToolSection } from "@/components/platform/ToolSection";
import { AI_CATALOG, DEFAULT_AI_PLAN, encodeAiPlan, findAiPreset, type AiPlan } from "@/lib/ai-nodes/catalog";
import { ApiError, apiFetch } from "@/lib/api-client";
import type { StackCategory, VerticalStack } from "@/lib/vertical-stacks/types";
import { StackSetup } from "./StackSetup";

const icons = new Map([
  ["medical-intake", Stethoscope], ["law-firm", Scale], ["real-estate", House],
  ["ecommerce", ShoppingBag], ["restaurant", Utensils], ["saas-analytics", ChartLine],
  ["personal-finance", Landmark], ["family-media", Cloud], ["home-network", Network], ["git-ci", GitBranch],
]);

const presetTargets = AI_CATALOG.map(item => "ai-" + item.id);
const categories = ["All", "Business", "Home", "Regulated"] as const;
type Category = StackCategory | "All";
type Catalog = { stacks: VerticalStack[]; canConfigure: boolean };

export function StackCatalog() {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    apiFetch("/api/vertical-stacks", { cache: "no-store", redirect: "error", signal: controller.signal })
      .then((response) => response.json())
      .then((data: Catalog) => {
        if (!controller.signal.aborted) setCatalog(data);
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        setError(cause instanceof ApiError && cause.status === 401
          ? "Sign in again to browse stacks."
          : "We could not load the stack catalog. Please try again.");
      });
    return () => controller.abort();
  }, [attempt]);

  if (error) return (
    <div role="alert" className="sy-card space-y-3">
      <p>{error}</p>
      <button type="button" className="sy-button" onClick={() => { setError(""); setAttempt(attempt + 1); }}>Retry</button>
    </div>
  );
  return catalog ? <CatalogBrowser {...catalog} /> : <p role="status" className="sy-muted">Loading stacks…</p>;
}

export function filterStacks(stacks: VerticalStack[], query: string, category: Category) {
  const terms = query.trim().toLowerCase().split(/\s+/);
  return stacks.filter((stack) => {
    if (category !== "All" && category !== stack.category) return false;
    const text = [
      stack.name, stack.summary, stack.category, stack.hardLocalAiOnly ? "Hard Local AI Only" : "",
      ...stack.services.flatMap((service) => [service.name, service.image, service.description]),
    ].join(" ").toLowerCase();
    return terms.every((term) => text.includes(term));
  });
}

// This plan belongs to a new workspace node. Never merge it into a stack's
// environment, networking settings or generated files.
function WorkspaceAiPlan({ canConfigure, presetId, reveal }: { canConfigure: boolean; presetId: string; reveal: boolean }) {
  const [plan, setPlan] = useState<AiPlan>({ ...DEFAULT_AI_PLAN, presetId });
  const canConnect = plan.tier !== "local" || !!findAiPreset(plan.presetId)?.modelId;
  return (
    <details open={reveal} className="sy-card group">
      <summary className="flex list-none items-center gap-3 rounded-md [&::-webkit-details-marker]:hidden">
        <Cpu aria-hidden="true" className="size-5 shrink-0 text-brand" />
        <span className="flex-1">
          <span className="block text-sm font-semibold">Plan your AI setup</span>
          <span className="sy-muted">Compare local models, voice tools and desktop assistants by hardware and privacy.</span>
        </span>
        <ChevronDown aria-hidden="true" className="size-4 shrink-0 group-open:rotate-180" />
      </summary>
      <div className="mt-4 space-y-4 border-t border-border-strong pt-4">
        <AiPlanner value={plan} onChange={setPlan} />
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="sy-muted max-w-prose">
            This plan is for a separate workspace connection. All stacks keep their original privacy rules and files.
          </p>
          {canConnect && canConfigure && (
            <Link className="sy-primary hover:bg-brand-deep" prefetch={false}
              href={`/?${new URLSearchParams({ tool: "ai", plan: encodeAiPlan(plan) })}`}>
              Review in workspace <ArrowRight aria-hidden="true" className="size-4" />
            </Link>
          )}
          {canConnect && !canConfigure && <p className="sy-muted">Ask a workspace editor to connect this model.</p>}
        </div>
      </div>
    </details>
  );
}

export function CatalogBrowser({ stacks, canConfigure }: Catalog) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<Category>("All");
  const [selected, setSelected] = useState<VerticalStack | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const results = filterStacks(stacks, query, category);
  const [preset, setPreset] = useState({ id: DEFAULT_AI_PLAN.presetId, revision: 0 });

  useEffect(() => {
    function jump() {
      // Resolve only public presets or setup dialogs present in the authorized catalog.
      const hash = location.hash;
      const stack = stacks.find(item => hash === "#setup-" + item.id);
      const choice = AI_CATALOG.find(item => hash === "#ai-" + item.id);
      if (stack) setSelected(stack);
      if (choice) setPreset(previous => ({ id: choice.id, revision: previous.revision + 1 }));
    }
    const frame = requestAnimationFrame(jump);
    window.addEventListener("hashchange", jump);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("hashchange", jump);
    };
  }, [stacks]);

  return (
    <section aria-label="Stack catalog" className="space-y-4">
      <ToolSection id="ai-catalog" title="AI catalog" alternateIds={presetTargets}>
        <WorkspaceAiPlan key={preset.revision} canConfigure={canConfigure} presetId={preset.id} reveal={preset.revision > 0} />
      </ToolSection>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="relative flex min-w-0 grow items-center sm:max-w-md">
          <Search aria-hidden="true" className="pointer-events-none absolute left-3 size-4 text-[var(--color-fg-muted)]" />
          <span className="sr-only">Search stacks and services</span>
          <input ref={search} className="sy-field w-full pl-10!" type="search" value={query} maxLength={128}
            onChange={(event) => setQuery(event.target.value)} placeholder="Search stacks and services" />
        </label>
        <div role="group" aria-label="Filter by category" className="flex flex-wrap gap-2">
          {categories.map((option) => (
            <button type="button" key={option} className={category === option ? "sy-primary" : "sy-button"}
              aria-pressed={category === option} onClick={() => setCategory(option)}>
              {category === option && <Check aria-hidden="true" className="size-4" />}{option}
            </button>
          ))}
        </div>
      </div>
      <p role="status" className="sy-muted text-sm">{results.length} of {stacks.length} stacks</p>
      {results.length === 0 && (
        <div className="sy-card space-y-3 text-center">
          <p>No stacks match your search.</p>
          <button type="button" className="sy-button" onClick={() => {
            setCategory("All");
            setQuery("");
            search.current?.focus();
          }}>Clear filters</button>
        </div>
      )}
      <ul className="sy-stagger grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {results.map((stack) => {
          const Icon = icons.get(stack.id) ?? Blocks;
          return (
            <li key={stack.id} className="sy-card flex min-w-0 flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="mr-1 rounded-lg bg-brand-soft p-2 text-brand">
                  <Icon aria-hidden="true" className="size-5" />
                </span>
                <span className="sy-muted text-sm">{stack.category}</span>
                {stack.hardLocalAiOnly && (
                  <span className="inline-flex items-center gap-1 rounded-md border border-[var(--color-border-strong)] px-2 py-1 text-xs font-medium text-[var(--color-ok)]">
                    <ShieldCheck aria-hidden="true" className="size-4" />Hard Local AI Only
                  </span>
                )}
              </div>
              <h2 className="text-lg leading-snug font-semibold">{stack.name}</h2>
              <p className="sy-muted grow text-sm leading-relaxed">{stack.summary}</p>
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--color-border-strong)] pt-3">
                <span className="sy-muted inline-flex items-center gap-1.5 text-sm">
                  <Layers aria-hidden="true" className="size-4" />{stack.services.length} services
                </span>
                <button type="button" className="sy-button" aria-haspopup="dialog" onClick={() => setSelected(stack)}>
                  View setup<span className="sr-only"> for {stack.name}</span><ArrowRight aria-hidden="true" className="size-4" />
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      {selected && createPortal(
        <StackSetup stack={selected} canConfigure={canConfigure} onClose={() => setSelected(null)} />,
        document.body,
      )}
    </section>
  );
}
