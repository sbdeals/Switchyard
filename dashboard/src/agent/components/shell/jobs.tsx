"use client";

import { useEffect, useState } from "react";
import { X } from "lucide-react";
import type { Job } from "@/agent/lib/core/types";
import { api, problemText } from "./api";
import { useLive } from "./live";
import { button, Problem } from "./panel-ui";

/** The last job of each subject, the newest first. Of two that are the same one, the first in the list counts. */
export const lastOfEach = (jobs: readonly Job[]): Job[] => [...jobs].sort((a, b) => b.startedAt - a.startedAt)
  .filter(({ kind, subject }, index, all) => index === all.findIndex((job) => job.kind === kind && job.subject === subject));

/** The last long job of these kinds for each subject: it runs, or it ended a while ago. */
export function useJobs(...kinds: Job["kind"][]): Job[] {
  const [jobs, setJobs] = useState<Job[]>([]);
  const wanted = kinds.join(" ");
  const load = async () => {
    const { jobs: now } = await api<{ jobs: Job[] }>("/api/agent/jobs").catch(() => ({ jobs: [] }));
    setJobs((before) => lastOfEach([...now, ...before.filter(({ state }) => state !== "running")]));
  };
  useEffect(() => {
    const first = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(first);
  }, []);
  useLive((event) => {
    if (event.type === "job") setJobs((before) => lastOfEach([event.job, ...before]));
  }, () => void load());
  return jobs.filter(({ kind }) => wanted.split(" ").includes(kind));
}

/** How far a long job is. A stopped or finished one shows nothing; a failed one says why. */
export function JobLine({ job, stoppable = true }: { job: Job | undefined; stoppable?: boolean }) {
  const [problem, setProblem] = useState("");
  if (!job || job.state === "done" || job.state === "stopped") return null;
  if (job.state === "failed") return <Problem text={job.error ?? "That didn't work. Try again."} />;
  // Rounded down: it isn't at 100% before it is through.
  const percent = job.progress === null ? null : Math.floor(job.progress * 100);
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
      <div className="flex items-center justify-between gap-3 text-[13px]">
        <span className="min-w-0 text-[var(--color-fg-muted)]">{job.title}{job.note && <span className="text-[var(--color-fg-subtle)]"> · {job.note}</span>}</span>
        <span className="flex shrink-0 items-center gap-1.5">
          {percent !== null && <span className="tabular-nums text-[var(--color-fg)]">{percent}%</span>}
          {stoppable && (
            <button type="button" className={button.quiet} aria-label={`Stop: ${job.title}`} onClick={() => void api(`/api/agent/jobs/${job.id}`, { method: "DELETE" }).catch((error) => setProblem(problemText(error)))}>
              <X className="size-3.5" aria-hidden="true" />
            </button>
          )}
        </span>
      </div>
      <div role="progressbar" aria-label={job.title} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined} className="h-1.5 overflow-hidden rounded-full bg-[var(--color-surface-hover)]">
        <div className={percent === null ? "h-full w-1/3 animate-pulse rounded-full bg-[var(--color-brand)]" : "h-full rounded-full bg-[var(--color-brand)] transition-[width] duration-500"} style={percent === null ? undefined : { width: `${percent}%` }} />
      </div>
      <Problem text={problem} />
    </div>
  );
}
