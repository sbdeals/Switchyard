import type { ContainerSample } from "./container-stats";

export const LIVE_METRICS_WINDOW_MS = 5 * 60_000;
export const LIVE_METRICS_INTERVAL_MS = 5_000;
const MAX_LIVE_SAMPLES = LIVE_METRICS_WINDOW_MS / LIVE_METRICS_INTERVAL_MS + 1;

export interface ServiceMetrics {
  status: "running" | "not-running" | "unavailable";
  sample: ContainerSample | null;
  containers: number;
}

/** Cached responses must not duplicate points or make the chart move backwards. */
export function appendLiveSample(
  previous: ContainerSample[],
  sample: ContainerSample,
  now = Date.now(),
): ContainerSample[] {
  const cutoff = now - LIVE_METRICS_WINDOW_MS;
  const recent = previous.filter((point) => point.ts >= cutoff);
  if (sample.ts < cutoff || (recent.length > 0 && sample.ts <= recent[recent.length - 1].ts)) {
    return recent.slice(-MAX_LIVE_SAMPLES);
  }
  return [...recent, sample].slice(-MAX_LIVE_SAMPLES);
}

/** Longer than that without a sample, and nobody knows what happened. A line across it would be a guess. */
const GAP_MS = 75_000;

export function withGaps(samples: ContainerSample[]): ContainerSample[] {
  return samples.flatMap((sample, i) => (i && sample.ts - samples[i - 1].ts > GAP_MS
    ? [{ ...sample, ts: samples[i - 1].ts + 1, cpu: null, memUsed: null }, sample] : [sample]));
}

/** Full minutes or hours for the axis, at most six, and none so near to the end that its label is cut off. */
export function roundTimes(from: number, to: number): number[] {
  const step = 60_000 * ([1, 5, 15, 60, 120, 360].find((minutes) => (to - from) / 60_000 / minutes < 6) ?? 1440);
  const zone = new Date(to).getTimezoneOffset() * 60_000;
  const times: number[] = [];
  for (let at = Math.ceil((from - zone) / step) * step + zone; at <= to - (to - from) * 0.07; at += step) times.push(at);
  return times;
}

type Visibility = Pick<Document, "hidden" | "addEventListener" | "removeEventListener">;

/** Poll only while visible; abort and ignore outstanding work when paused or disposed. */
export function startVisiblePolling<T>({
  load,
  onValue,
  onError,
  visibility,
  intervalMs = LIVE_METRICS_INTERVAL_MS,
}: {
  load: (signal: AbortSignal) => Promise<T>;
  onValue: (value: T) => void;
  onError: (error: unknown) => void;
  visibility: Visibility;
  intervalMs?: number | null;
}): () => void {
  let disposed = false;
  let controller: AbortController | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const poll = async () => {
    if (disposed || visibility.hidden || controller) return;
    const request = new AbortController();
    controller = request;
    try {
      const value = await load(request.signal);
      if (!disposed && controller === request && !request.signal.aborted) onValue(value);
    } catch (error) {
      if (!disposed && controller === request && !request.signal.aborted) onError(error);
    } finally {
      if (controller === request) controller = null;
    }
  };

  const pause = () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
    controller?.abort();
    controller = null;
  };
  const updateVisibility = () => {
    pause();
    if (disposed || visibility.hidden) return;
    void poll();
    if (intervalMs !== null) timer = setInterval(() => void poll(), intervalMs);
  };

  visibility.addEventListener("visibilitychange", updateVisibility);
  updateVisibility();
  return () => {
    disposed = true;
    pause();
    visibility.removeEventListener("visibilitychange", updateVisibility);
  };
}
