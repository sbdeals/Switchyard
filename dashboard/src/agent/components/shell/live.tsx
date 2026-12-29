"use client";

import { createContext, useContext, useEffect, useEffectEvent, useMemo, useRef } from "react";
import type { LiveEvent } from "@/agent/lib/core/types";
import { noAnswer } from "@/agent/lib/reach";
import { api } from "./api";

interface Listener { event(event: LiveEvent): void; back(first: boolean): void }
const LiveContext = createContext<{ add(listener: Listener): () => void; keep(): () => void }>({ add: () => () => {}, keep: () => () => {} });

/** Browsers allow six connections to one address: a tab nobody looks at gives its one back. */
const HIDDEN_MS = 30_000;
const RETRY_MS = 5_000;
/** Every 20 seconds the server says that it is there. */
const SILENT_MS = 50_000;

/** One connection per page. Everything that wants news shares it. */
export function LiveProvider({ enabled, children }: { enabled: boolean; children: React.ReactNode }) {
  const listeners = useRef(new Set<Listener>());
  const kept = useRef(0);
  const value = useMemo(() => ({
    add(listener: Listener) {
      listeners.current.add(listener);
      return () => void listeners.current.delete(listener);
    },
    keep() {
      kept.current++;
      return () => void kept.current--;
    },
  }), []);

  useEffect(() => {
    if (!enabled) return;
    const all = listeners.current;
    let source: EventSource | null = null;
    let opened = false;
    let retry: number | undefined;
    let hide: number | undefined;
    let refused = false;
    let heard = 0;
    const alive = () => { heard = Date.now(); };
    const close = () => {
      window.clearTimeout(retry);
      source?.close();
      source = null;
    };
    const open = () => {
      close();
      alive();
      source = new EventSource("/api/agent/live");
      source.addEventListener("alive", alive);
      source.addEventListener("open", () => {
        alive();
        refused = false;
        // Something may have happened that nobody told this page: during a break, or while it was being built.
        all.forEach((listener) => listener.back(!opened));
        opened = true;
      });
      source.addEventListener("message", (message) => {
        alive();
        const event = JSON.parse(message.data) as LiveEvent;
        all.forEach((listener) => listener.event(event));
      });
      source.addEventListener("error", () => {
        noAnswer();
        // CONNECTING: the browser is already trying again by itself.
        if (source?.readyState !== EventSource.CLOSED) return;
        retry = window.setTimeout(open, RETRY_MS);
        // The server said no, and this line can't say why. If the sign-in has ended, any other question says so.
        if (!refused) void api("/api/agent/assistant").catch(() => {});
        refused = true;
      });
    };
    const leave = () => {
      if (kept.current > 0) hide = window.setTimeout(leave, HIDDEN_MS);
      else close();
    };
    const onVisibility = () => {
      window.clearTimeout(hide);
      if (document.visibilityState === "hidden") hide = window.setTimeout(leave, HIDDEN_MS);
      else if (!source) open();
    };
    open();
    // A computer that loses its power, or a line that is cut somewhere on the way, doesn't say so.
    const watch = window.setInterval(() => {
      if (!source || Date.now() - heard < SILENT_MS) return;
      noAnswer();
      open();
    }, 10_000);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(watch);
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearTimeout(hide);
      close();
    };
  }, [enabled]);

  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}

/** `onBack`: the connection was gone for a while, so load what you show again. `onOpen`: it is there for the first time. */
export function useLive(onEvent: (event: LiveEvent) => void, onBack?: () => void, onOpen?: () => void): void {
  const { add } = useContext(LiveContext);
  const event = useEffectEvent(onEvent);
  const back = useEffectEvent((first: boolean) => (first ? onOpen : onBack)?.());
  useEffect(() => add({ event: (e) => event(e), back: (first) => back(first) }), [add]);
}

/** While `on`, the page hears the news even when nobody looks at it: somebody waits for an answer that is read out. */
export function useKeepLive(on: boolean): void {
  const { keep } = useContext(LiveContext);
  useEffect(() => (on ? keep() : undefined), [on, keep]);
}
