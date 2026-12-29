"use client";

import { useState } from "react";
import type { Job } from "@/agent/lib/core/types";
import type { BrainInfo } from "@/agent/lib/models/types";
import { problemText } from "@/agent/components/shell/api";
import { useJobs } from "@/agent/components/shell/jobs";
import { useLive } from "@/agent/components/shell/live";
import { useLoad } from "@/agent/components/shell/use-load";

const SOON_MS = 3_000;
const LATER_MS = 15_000;

export interface BrainAccess { brain: BrainInfo | null; problem: string; jobs: Job[]; reload(): Promise<void> }

/** Everything about the brain, always as it is now. */
export function useBrain(): BrainAccess {
  const [soon, setSoon] = useState(false);
  const { data: brain, problem, load, setData } = useLoad<BrainInfo>("/api/agent/brain", {
    every: soon ? SOON_MS : LATER_MS,
    again: (event) => (event.type === "settings" && event.area === "brain") || (event.type === "job" && event.job.kind === "model" && event.job.state !== "running"),
  });
  // The owner is about to do something outside of Switchyard, and nobody will tell this page.
  const waits = Boolean(brain && (brain.engine.needsProgram || (!brain.engine.gets && !brain.ways.find(({ kind }) => kind === "local")?.models.length)));
  if (waits !== soon) setSoon(waits);
  useLive((event) => { if (event.type === "brain") setData((now) => now && { ...now, state: event.state }); });
  return { brain, problem, jobs: useJobs("model"), reload: load };
}

export interface Acting {
  /** What is being done right now. Nothing else can be started meanwhile. */
  busy: string;
  /** Why the last thing with this name didn't work. */
  failed(what: string): string;
  act(what: string, work: () => Promise<unknown>): Promise<boolean>;
}

/** What the owner does here, one thing at a time. Each has a name, so that its waiting and its problem show where the button is. */
export function useAct(after: () => Promise<void>): Acting {
  const [busy, setBusy] = useState("");
  const [problem, setProblem] = useState({ what: "", text: "" });
  return {
    busy,
    failed: (what) => (problem.what === what ? problem.text : ""),
    async act(what, work) {
      setBusy(what);
      setProblem({ what: "", text: "" });
      try {
        await work();
        return true;
      } catch (error) {
        setProblem({ what, text: problemText(error) });
        return false;
      } finally {
        await after();
        setBusy("");
      }
    },
  };
}
