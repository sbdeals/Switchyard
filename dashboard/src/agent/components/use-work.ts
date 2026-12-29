"use client";

import { useCallback, useContext, useLayoutEffect, useRef, useState, useTransition } from "react";
import { useIsPresent } from "framer-motion";
import { noting, Place, tellUnheard } from "@/agent/lib/unheard";

export type StartWork = (work: () => Promise<void>) => void;

/**
 * Like useTransition, for work that waits for the server. While an async function
 * runs inside a transition, React holds all others back, and Next opens each page
 * and tab in one: for as long as a database took to start, no click led anywhere.
 *
 * So everybody can go on before the work is over. If it fails after its form was closed,
 * the frame around all pages says so.
 */
export function useWork({ open = true, place }: { open?: boolean; place?: string } = {}): [busy: boolean, start: StartWork] {
  const [running, setRunning] = useState(0);
  const [, startTransition] = useTransition();
  const around = useContext(Place);
  const named = place ?? around;
  // While something slides out of the page, nobody reads it anymore.
  const stillOpen = useStillOpen(useIsPresent() && open);
  const start = useCallback<StartWork>(async (work) => {
    const still = stillOpen();
    setRunning((now) => now + 1);
    try {
      const { failure } = await noting(work);
      if (failure && !still()) tellUnheard(named, failure);
    } catch (failure) {
      // The nearest error boundary shows it.
      startTransition(() => { throw failure; });
    } finally {
      setRunning((now) => now - 1);
    }
  }, [named, stillOpen]);
  return [running > 0, start];
}

/** Asked when some work begins, the answer says later whether this has been open in front of the user ever since. */
export function useStillOpen(open: boolean): () => () => boolean {
  const changes = useRef(0);
  useLayoutEffect(() => () => { changes.current++; }, [open]);
  return useCallback(() => {
    const before = changes.current;
    return () => changes.current === before;
  }, []);
}
