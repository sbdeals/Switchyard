"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Feed } from "@/agent/lib/activity/feed";
import { filterFrom, fits } from "@/agent/lib/activity/filters";
import { arrive, catchUp, extend, type List } from "@/agent/lib/activity/list";
import type { ActivityEntry } from "@/agent/lib/core/types";
import { api, problemText } from "@/agent/components/shell/api";
import { useLive } from "@/agent/components/shell/live";
import { useAgain } from "@/agent/components/shell/use-load";

const EMPTY: List = { entries: [], older: false, me: [], fresh: new Set() };
/** As many as the server gives at once, so that hardly any break is too long to catch up with. */
const MOST = "199";

type Shown = { view: string; list: List };
/** The list as it was left: Back from an app leads to the same place in it. */
let left: Shown | null = null;

const add = (list: List, entry: ActivityEntry, view: string): List =>
  fits(entry, filterFrom(new URLSearchParams(view)), list.me) ? arrive(list, entry) : list;

/** The list for one view ("?who=me&failed=1"), page by page, with everything that happens while it is open. */
export function useFeed(view: string) {
  // What was new when it was left isn't any more.
  const [shown, setShown] = useState<Shown | null>(() => (left?.view === view ? { view, list: { ...left.list, fresh: new Set() } } : null));
  useEffect(() => { left = shown; }, [shown]);
  /** `older`: it was the way further back that didn't work. */
  const [problem, setProblem] = useState({ text: "", older: false });
  const [busy, setBusy] = useState(false);
  const running = useRef<AbortController | null>(null);
  /** What happens while a page is on its way: that page may not know it yet. */
  const meanwhile = useRef<ActivityEntry[]>([]);

  const get = useCallback(async (part: Record<string, string>, join: (list: List, page: Feed) => List) => {
    running.current?.abort();
    const request = (running.current = new AbortController());
    meanwhile.current = [];
    setBusy(true);
    try {
      const query = new URLSearchParams([...new URLSearchParams(view), ...Object.entries(part)]);
      const page = await api<Feed>(`/api/agent/activity/feed?${query}`, { signal: request.signal });
      if (request.signal.aborted) return;
      const news = meanwhile.current;
      setShown((old) => ({ view, list: news.reduce((list, entry) => add(list, entry, view), join(old?.view === view ? old.list : EMPTY, page)) }));
      setProblem({ text: "", older: false });
    } catch (error) {
      if (!request.signal.aborted) setProblem({ text: problemText(error), older: "before" in part });
    } finally {
      if (!request.signal.aborted) {
        running.current = null;
        setBusy(false);
      }
    }
  }, [view]);

  const refresh = useCallback(() => void get(left?.view === view ? { limit: MOST } : {}, catchUp), [get, view]);
  useEffect(() => {
    const first = window.setTimeout(refresh, 0);
    return () => {
      window.clearTimeout(first);
      running.current?.abort();
    };
  }, [refresh]);

  useLive((event) => {
    if (event.type !== "activity") return;
    if (running.current) meanwhile.current.push(event.entry);
    setShown((old) => old && { ...old, list: add(old.list, event.entry, old.view) });
  }, refresh);

  useAgain(problem.text !== "" && !problem.older, refresh);

  const last = shown?.list.entries.at(-1)?.id;
  return {
    /** Until the first page of a new view is there, the one before stays. */
    list: shown?.list ?? null,
    old: shown !== null && shown.view !== view,
    problem, busy,
    again: refresh,
    older: () => { if (last) void get({ before: last }, extend); },
  };
}
