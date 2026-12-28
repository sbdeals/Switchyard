"use client";

import { createContext, useCallback, useContext, useRef, useState } from "react";
import type { AssistantInfo } from "@/agent/lib/assistant/types";
import type { LiveEvent } from "@/agent/lib/core/types";
import { api } from "./api";
import { useLive } from "./live";

interface AssistantContextValue {
  /** null: this person may not use the assistant, or it could not be loaded. */
  info: AssistantInfo | null;
  reload(): Promise<void>;
}
const AssistantContext = createContext<AssistantContextValue>({ info: null, reload: async () => {} });

export function AssistantProvider({ initial, children }: { initial: AssistantInfo | null; children: React.ReactNode }) {
  const [info, setInfo] = useState(initial);
  // Dokploy wasn't up yet when this page was opened, and it came back by itself.
  if (!info && initial) setInfo(initial);
  const loading = useRef<Promise<void> | null>(null);
  const asked = useRef(false);
  const reload = useCallback(() => {
    // Several events can arrive for one change: one request at a time, and one more for what came during it.
    asked.current = true;
    loading.current ??= (async () => {
      while (asked.current) {
        asked.current = false;
        await api<AssistantInfo>("/api/agent/assistant").then(setInfo, () => { /* Keep what was there; the next event tries again. */ });
      }
      loading.current = null;
    })();
    return loading.current;
  }, []);
  useLive((event: LiveEvent) => {
    if (event.type === "presence") {
      setInfo((current) => current && { ...current, presence: event.presence, note: event.note ?? "" });
    } else if (event.type === "approval" || event.type === "incident" || event.type === "settings") {
      void reload();
    }
  }, () => void reload());
  return <AssistantContext.Provider value={{ info, reload }}>{children}</AssistantContext.Provider>;
}

export const useAssistant = (): AssistantContextValue => useContext(AssistantContext);
