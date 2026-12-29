/**
 * Server-Sent-Events plumbing of the live log: response headers, line-buffering
 * of what comes in, and teardown when nobody looks any more.
 */
import "server-only";
import { askAgain } from "./core/ask-again";

export const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
};

const MAX_PENDING_CHARS = 64 * 1024;
/** What may wait for a slow page. */
const WAITING_BYTES = 256 * 1024;

/** Cuts what comes in into lines. The last one can still be growing. */
function lineReader(emit: (line: string, continuation: boolean) => void) {
  const decoder = new TextDecoder();
  let buf = "";
  let continuation = false;
  const emitLine = (line: string, forced = false) => {
    if (!line || (!forced && !continuation && !line.trim())) return;
    emit(line, continuation);
  };
  return {
    onData(chunk: Buffer) {
      buf += decoder.decode(chunk, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        emitLine(line);
        continuation = false;
      }
      while (buf.length > MAX_PENDING_CHARS) {
        let end = MAX_PENDING_CHARS;
        // Keep a surrogate pair together when splitting a decoded string.
        const last = buf.charCodeAt(end - 1);
        if (last >= 0xd800 && last <= 0xdbff) end--;
        emitLine(buf.slice(0, end), true);
        continuation = true;
        buf = buf.slice(end);
      }
    },
    finish() {
      emitLine(buf + decoder.decode());
      buf = "";
    },
  };
}

/**
 * Stream line-oriented sources as SSE. `follow` lets them join, now or later,
 * and gives back how to stop them all. `toEvent` maps each complete line to a
 * full SSE chunk (e.g. `data: {...}\n\n`), or null to skip the line.
 * Oversized partial lines are emitted in bounded fragments; `continuation`
 * indicates that an earlier fragment of the same line has already been emitted.
 * `ask`: whether this person may still look, as it was asked at the beginning.
 */
export function sseFromLines<Source extends { stream: NodeJS.ReadableStream }>(
  follow: (join: (source: Source) => void) => () => void,
  request: Request,
  toEvent: (line: string, continuation: boolean, source: Source) => string | null,
  initialEvent: string,
  ask: () => Promise<unknown>,
): Response {
  const encoder = new TextEncoder();
  const open = new Set<NodeJS.ReadableStream>();
  let closed = false;
  let close = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(initialEvent));
      const stop = follow((source) => {
        const { stream } = source;
        const { onData, finish } = lineReader((line, continuation) => {
          const event = closed ? null : toEvent(line, continuation, source);
          if (event !== null) controller.enqueue(encoder.encode(event));
        });
        const done = () => { if (open.delete(stream)) finish(); };
        open.add(stream);
        stream.on("data", (chunk: Buffer) => {
          onData(chunk);
          if (!closed && controller.desiredSize! <= 0) for (const one of open) one.pause();
        });
        for (const event of ["end", "close", "error"]) stream.on(event, done);
      });
      const settle = askAgain(ask, () => close());
      close = () => {
        if (closed) return;
        closed = true;
        settle();
        stop();
        request.signal.removeEventListener("abort", close);
        try {
          controller.close();
        } catch {
          /* The page has closed it. */
        }
      };
      request.signal.addEventListener("abort", close);
      if (request.signal.aborted) close();
    },
    pull() {
      for (const stream of open) stream.resume();
    },
    cancel() {
      close();
    },
  }, new ByteLengthQueuingStrategy({ highWaterMark: WAITING_BYTES }));
  return new Response(body, { headers: SSE_HEADERS });
}
