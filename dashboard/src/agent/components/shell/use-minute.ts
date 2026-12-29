"use client";

import { useSyncExternalStore } from "react";

const MINUTE = 60_000;

/** The clock, a minute at a time. 0 while the server draws the page: it doesn't know what time it is for the owner. */
export function useMinute(): number {
  return useSyncExternalStore(
    (listener) => { const timer = window.setInterval(listener, MINUTE / 4); return () => window.clearInterval(timer); },
    () => Math.floor(Date.now() / MINUTE) * MINUTE,
    () => 0,
  );
}
