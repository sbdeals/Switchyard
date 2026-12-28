/**
 * Work that takes minutes: getting a model, installing a kit, making a backup.
 * Pages see it move (LiveEvent "job") and can stop it. Kept in memory: a
 * restart ends the work, so there is nothing to continue from.
 */
import "server-only";
import { redactErrorMessage } from "../error-redaction";
import { newId } from "./ids";
import { publish } from "./live";
import { Refusal, wordsFor } from "./route";
import type { Job } from "./types";

const KEEP_FINISHED = 30;
const TELL_EVERY_MS = 250;

export interface JobHandle {
  readonly id: string;
  /** Aborted when somebody presses Stop. */
  readonly signal: AbortSignal;
  /** 0 to 1, or null when nobody can say. */
  progress(value: number | null, note?: string): void;
}

interface Running { job: Job; stop: AbortController; done: Promise<Job> }
const g = globalThis as unknown as { __switchyardJobs?: Map<string, Running> };
const jobs = (g.__switchyardJobs ??= new Map());

const tell = (job: Job) => publish({ type: "job", job: { ...job } });

/**
 * Starts the work and returns at once. The same thing asked for twice is one job.
 * `work` returns the last note, for example "Llama is ready".
 */
export function startJob(what: Pick<Job, "kind" | "subject" | "title" | "conversationId">, work: (job: JobHandle) => Promise<string | void>): Job {
  const same = [...jobs.values()].find(({ job }) => job.state === "running" && job.kind === what.kind && job.subject === what.subject);
  if (same) return { ...same.job };
  const stop = new AbortController();
  const job: Job = { ...what, id: newId("job"), state: "running", progress: null, note: "", startedAt: Date.now(), finishedAt: null };
  let told = 0;
  let later: NodeJS.Timeout | undefined;
  const tellNow = () => { clearTimeout(later); later = undefined; told = Date.now(); tell(job); };
  const end = (change: Partial<Job>) => { Object.assign(job, change, { finishedAt: Date.now() }); tellNow(); forgetOld(); return { ...job }; };
  const handle: JobHandle = {
    id: job.id,
    signal: stop.signal,
    progress(value, note) {
      if (job.state !== "running" || stop.signal.aborted) return;
      job.progress = value === null ? null : Math.min(1, Math.max(0, value));
      if (note !== undefined) job.note = note;
      // Downloads report hundreds of times a second.
      const wait = told + TELL_EVERY_MS - Date.now();
      if (wait <= 0) tellNow();
      else later ??= setTimeout(tellNow, wait);
    },
  };
  const done = Promise.resolve().then(() => work(handle)).then(
    (note) => end(stop.signal.aborted ? { state: "stopped", note: "" } : { state: "done", progress: 1, note: note ?? job.note }),
    (error) => {
      if (stop.signal.aborted) return end({ state: "stopped", note: "" });
      if (!(error instanceof Refusal)) console.error(`[job] ${job.kind} ${job.subject}:`, redactErrorMessage(error, "failed"));
      return end({ state: "failed", error: wordsFor(error) });
    },
  );
  jobs.set(job.id, { job, stop, done });
  tellNow();
  return { ...job };
}

/** Oldest first: the running ones and the last finished ones. */
export function listJobs(): Job[] {
  return [...jobs.values()].map(({ job }) => ({ ...job }));
}

export function runningJob(kind: Job["kind"], subject?: string): Job | null {
  return listJobs().find((job) => job.state === "running" && job.kind === kind && (subject === undefined || job.subject === subject)) ?? null;
}

export function stopJob(id: string): Job | null {
  const found = jobs.get(id);
  if (!found) return null;
  const { job, stop } = found;
  // It may have to put things in order first. The page shows at once that it heard.
  if (job.state === "running") { job.note = "Stopping"; tell(job); }
  stop.abort();
  return { ...job };
}

/** For work that has to know how another job ended. */
export async function jobEnd(id: string): Promise<Job | null> {
  return (await jobs.get(id)?.done) ?? null;
}

function forgetOld(): void {
  const finished = [...jobs.entries()].filter(([, { job }]) => job.state !== "running");
  for (const [id] of finished.slice(0, -KEEP_FINISHED)) jobs.delete(id);
}
