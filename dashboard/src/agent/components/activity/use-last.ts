"use client";

import { useEffect } from "react";
import { useLoad } from "@/agent/components/shell/use-load";

const last = new Map<string, unknown>();

/** Like `useLoad`, but what was there the last time is there at once: Back finds the page as it was left. */
export function useLast<T>(...[path, options]: Parameters<typeof useLoad>) {
  const { data, ...rest } = useLoad<T>(path, options);
  useEffect(() => { if (data) last.set(path, data); }, [path, data]);
  return { ...rest, data: data ?? (last.get(path) as T | undefined) ?? null };
}
