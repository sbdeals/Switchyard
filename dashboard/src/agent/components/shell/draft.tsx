"use client";

import { createContext, useCallback, useContext, useState } from "react";

type Drafts = Readonly<Record<string, unknown>>;
const All = createContext<[Drafts, React.Dispatch<React.SetStateAction<Drafts>>]>([{}, () => {}]);

/** Keeps what somebody has begun to write, for as long as they are signed in. */
export function DraftProvider({ children }: { children: React.ReactNode }) {
  return <All value={useState<Drafts>({})}>{children}</All>;
}

/** Like useState, but what it holds is still there when they come back from another page. */
export function useDraft<T>(name: string, empty: T): [T, (next: T | ((now: T) => T)) => void] {
  const [drafts, setDrafts] = useContext(All);
  const set = useCallback((next: T | ((now: T) => T)) => setDrafts((all) => {
    const now = (all[name] ?? empty) as T;
    return { ...all, [name]: next instanceof Function ? next(now) : next };
  }), [name, empty, setDrafts]);
  return [(drafts[name] ?? empty) as T, set];
}
