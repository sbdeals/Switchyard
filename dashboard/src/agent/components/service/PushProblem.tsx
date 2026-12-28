"use client";

import { useEffect, useState, type ReactNode } from "react";
import { pushProblemAction } from "@/agent/lib/client-actions";

/**
 * What has to be done before a Git host can tell Dokploy about new code, and
 * `then` what happens. If it can already: `otherwise`. Without an answer nothing
 * is said at all.
 */
export function PushProblem({ then, otherwise = null }: { then?: string; otherwise?: ReactNode }) {
  const [problem, setProblem] = useState<string | null>();
  useEffect(() => {
    let active = true;
    void pushProblemAction().then((res) => { if (active && res.ok) setProblem(res.problem); });
    return () => { active = false; };
  }, []);
  if (problem === null) return otherwise;
  return problem && <p className="text-xs leading-relaxed text-[var(--color-warn)]">{[problem, then].filter(Boolean).join(" ")}</p>;
}
