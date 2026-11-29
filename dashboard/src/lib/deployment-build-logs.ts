import { parseAnsi, type ParsedAnsi } from "./ansi";

export const BUILD_LOG_LINE_LIMIT = 10_000;
export const BUILD_LOG_CHARACTER_LIMIT = 2 * 1024 * 1024;
export const BUILD_LOG_POLL_INTERVAL = 2500;

/** Ignore unsupported/terminal states: completed logs remain readable without polling. */
export function isBuildInProgress(status: string | null | undefined): boolean {
  return ["running", "building", "queued", "pending"].includes(status ?? "");
}

/** Drop partial oversized lines instead of exposing a truncated credential suffix. */
export function boundBuildLogs(logs: string): string {
  let bounded = logs;
  if (bounded.length > BUILD_LOG_CHARACTER_LIMIT) {
    bounded = bounded.slice(-BUILD_LOG_CHARACTER_LIMIT);
    const boundary = bounded.indexOf("\n");
    bounded = boundary < 0 ? "[Oversized log line omitted.]" : bounded.slice(boundary + 1);
  }
  return bounded.split("\n").slice(-BUILD_LOG_LINE_LIMIT).join("\n");
}

/** Parse the full log first so colors can carry across lines and CR progress works. */
export function filterBuildLogs(logs: string, filter: string): ParsedAnsi {
  const parsed = parseAnsi(logs);
  if (!filter) return parsed;
  const query = filter.toLocaleLowerCase();
  const selected = parsed.text.split("\n").map((line) => line.toLocaleLowerCase().includes(query));
  const spans: ParsedAnsi["spans"] = [];
  let line = 0;
  for (const span of parsed.spans) {
    const segments = span.text.split("\n");
    segments.forEach((text, index) => {
      if (selected[line] && text) spans.push({ text, style: span.style });
      if (index < segments.length - 1) {
        if (selected[line]) spans.push({ text: "\n", style: span.style });
        line++;
      }
    });
  }
  return { spans, text: spans.map((span) => span.text).join("") };
}

/** Schedule only after the previous read settles; cancellation also aborts it. */
export function pollBuildLogs({
  read, onLogs, onError, follow, interval = BUILD_LOG_POLL_INTERVAL,
}: {
  read: (signal: AbortSignal) => Promise<{ logs: string; status?: string }>;
  onLogs: (logs: string, status?: string) => void;
  onError: (error: unknown) => void;
  follow: boolean;
  interval?: number;
}): () => void {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = async () => {
    let keepFollowing = follow;
    try {
      const result = await read(controller.signal);
      if (controller.signal.aborted) return;
      onLogs(result.logs, result.status);
      if (result.status !== undefined) keepFollowing = follow && isBuildInProgress(result.status);
    } catch (error) {
      if (controller.signal.aborted) return;
      onError(error);
    }
    if (!controller.signal.aborted && keepFollowing) timer = setTimeout(tick, interval);
  };
  void tick();
  return () => { controller.abort(); clearTimeout(timer); };
}
