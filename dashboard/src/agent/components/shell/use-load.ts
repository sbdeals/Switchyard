"use client";

import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import type { LiveEvent } from "@/agent/lib/core/types";
import { api, problemText } from "@/agent/components/shell/api";
import { useLive } from "@/agent/components/shell/live";

const AGAIN_MS = 10_000;

/** As long as something is missing, try again while somebody looks: whoever didn't answer is often back after a minute. */
export function useAgain(missing: boolean, load: () => void): void {
  const again = useEffectEvent(load);
  useEffect(() => {
    if (!missing) return;
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") again(); }, AGAIN_MS);
    return () => window.clearInterval(timer);
  }, [missing]);
}

/** Load a list, and load it again when something about it changed. */
export function useLoad<T>(path: string, { again, every }: { again?: (event: LiveEvent) => boolean; every?: number } = {}) {
  const [data, setData] = useState<T | null>(null);
  const [problem, setProblem] = useState("");
  const [loading, setLoading] = useState(false);
  const running = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    running.current?.abort();
    const request = (running.current = new AbortController());
    setLoading(true);
    try {
      const next = await api<T>(path, { signal: request.signal });
      if (!request.signal.aborted) { setData(next); setProblem(""); }
    } catch (error) {
      if (!request.signal.aborted) setProblem(problemText(error));
    } finally {
      if (!request.signal.aborted) setLoading(false);
    }
  }, [path]);
  useEffect(() => {
    const first = window.setTimeout(() => void load(), 0);
    const timer = every ? window.setInterval(() => { if (document.visibilityState === "visible") void load(); }, every) : undefined;
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
      running.current?.abort();
    };
  }, [load, every]);
  useLive((event) => { if (again?.(event)) void load(); }, () => void load());
  useAgain(problem !== "", () => void load());
  return { data, problem, loading, load, setData };
}
