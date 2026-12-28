import { parseAnsi, type ParsedAnsi } from "@/agent/lib/ansi";
import { logConnectionError } from "@/agent/lib/api-client";
import { addInOrder } from "@/agent/lib/log-export";

export interface Line extends ParsedAnsi {
  /** Lines are taken off the front, so the place in the list says nothing. */
  id: number;
  ts: number;
  stored?: boolean;
  part?: string;
}

interface Screen {
  lines(lines: Line[]): void;
  connected(): void;
  broken(): void;
  problem(text: string): void;
}

const MOST = 2_000;
/** Often enough for the eye. A page that draws each line on its own can't keep up with a busy app. */
const SHOW_MS = 100;
const RETRY_MS = 5_000;

/** Keeps the log of an app on the screen, until somebody ends it. */
export function followLog(url: string, screen: Screen): () => void {
  let lines: Line[] = [], next = 0, isNew = true;
  let source: EventSource, probe: AbortController | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined, show: ReturnType<typeof setTimeout> | undefined;

  const open = () => {
    source = new EventSource(url);
    source.addEventListener("open", () => { probe?.abort(); screen.connected(); });
    // It begins again with the last lines. What is on the screen stays there until they come.
    source.addEventListener("reset", () => { isNew = true; });
    source.addEventListener("message", ({ data }) => {
      const { text, ts, stored, part } = JSON.parse(data) as { ts: number; text: string; stored?: boolean; part?: string };
      const before = isNew ? [] : lines.length > MOST ? lines.slice(-MOST * 0.75) : lines;
      isNew = false;
      lines = addInOrder(before, { ...parseAnsi(text), ts, stored, part, id: next++ });
      show ??= setTimeout(() => { show = undefined; screen.lines(lines); }, SHOW_MS);
    });
    source.addEventListener("error", () => {
      screen.broken();
      probe?.abort();
      const { signal } = probe = new AbortController();
      logConnectionError(url, signal).catch((error: unknown) => {
        if (!signal.aborted) screen.problem(error instanceof Error ? error.message : "Logs unavailable.");
      });
      // Otherwise the browser is already connecting again by itself.
      if (source.readyState === EventSource.CLOSED) retry = setTimeout(open, RETRY_MS);
    });
  };
  open();
  return () => {
    probe?.abort();
    clearTimeout(retry);
    clearTimeout(show);
    source.close();
  };
}
