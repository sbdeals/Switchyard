"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowRight, Blocks, ChartLine, Check, Cloud, GitBranch, House, Landmark,
  Layers, Network, Scale, Search, ShieldCheck, ShoppingBag, Stethoscope, Utensils,
} from "lucide-react";
import { ApiError, apiFetch } from "@/lib/api-client";
import type { StackCategory, VerticalStack } from "@/lib/vertical-stacks/types";
import { StackSetup } from "./StackSetup";

const icons = new Map([
  ["medical-intake", Stethoscope], ["law-firm", Scale], ["real-estate", House],
  ["ecommerce", ShoppingBag], ["restaurant", Utensils], ["saas-analytics", ChartLine],
  ["personal-finance", Landmark], ["family-media", Cloud], ["home-network", Network], ["git-ci", GitBranch],
]);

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

export function CatalogBrowser({ stacks, canConfigure }: Catalog) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<Category>("All");
  const [selected, setSelected] = useState<VerticalStack | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const results = filterStacks(stacks, query, category);

  return (
    <section aria-label="Stack catalog" className="space-y-4">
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
      <ul className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {results.map((stack) => {
          const Icon = icons.get(stack.id) ?? Blocks;
          return (
            <li key={stack.id} className="sy-card flex min-w-0 flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="mr-1 rounded-xl bg-[var(--color-violet-soft)] p-2.5 text-[var(--color-violet)]">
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
