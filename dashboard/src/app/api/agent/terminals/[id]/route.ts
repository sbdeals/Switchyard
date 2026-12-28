import { askAgain } from "@/agent/lib/core/ask-again";
import { answer, bodyOf, forPerson, Refusal } from "@/agent/lib/core/route";
import { closeTerminal, followTerminal, resizeTerminal, terminalFor, typeInto, type Piece, type Terminal } from "@/agent/lib/core/terminals";
import type { Account } from "@/agent/lib/dokploy";
import { SSE_HEADERS } from "@/agent/lib/sse";
import { refusalFor } from "../rights";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Every key that is typed is a request. To look up all apps for each one would make typing slow. */
const GOOD_FOR_MS = 5_000;

type Params = Promise<{ id: string }>;

/** Their terminal, or the answer for somebody who may not be in there (any more). */
async function theirs(request: Request, params: Params, person: Account, goodFor = GOOD_FOR_MS): Promise<Terminal | Response> {
  const terminal = terminalFor((await params).id, person.email);
  if (!terminal) throw new Refusal("This terminal is closed.", 404);
  if (Date.now() - terminal.allowedAt < goodFor) return terminal;
  const refused = await refusalFor(request, terminal.app);
  if (refused) return lost(terminal, refused);
  terminal.allowedAt = Date.now();
  return terminal;
}

/** Whoever loses the right to be in there loses what they started, too. After signing out it goes on: they may come back. */
async function lost(terminal: Terminal, refused: Response): Promise<Response> {
  if (refused.status === 403) await closeTerminal(terminal.id);
  return refused;
}

function eventOf(piece: Piece): string {
  if (piece.kind === "quiet") return ": still here\n\n";
  if (piece.kind === "end") return `event: end\ndata: ${JSON.stringify({ code: piece.code })}\n\n`;
  // The id is where the next piece begins, so that a browser that lost the line goes on right there.
  return `id: ${piece.from + piece.bytes.length}\ndata: ${JSON.stringify({ from: piece.from, bytes: piece.bytes.toString("base64"), again: piece.again })}\n\n`;
}

/** What it writes, as it comes. `?from=1200` or a Last-Event-ID: not again what the page has already. */
export const GET = (request: Request, { params }: RouteContext<"/api/agent/terminals/[id]">) => forPerson(request, async (person) => {
  const terminal = await theirs(request, params, person, 0);
  if (terminal instanceof Response) return terminal;
  const from = Number(request.headers.get("last-event-id") ?? new URL(request.url).searchParams.get("from")) || 0;
  const left = new AbortController();
  const pieces = followTerminal(terminal.id, from, AbortSignal.any([request.signal, left.signal]));
  const encoder = new TextEncoder();
  const stop = askAgain(() => refusalFor(request, terminal.app), (refused) => {
    left.abort();
    void lost(terminal, refused);
  });
  const stream = new ReadableStream({
    async pull(controller) {
      const { value, done } = await pieces.next();
      if (!done && !left.signal.aborted) return controller.enqueue(encoder.encode(eventOf(value)));
      stop();
      controller.close();
    },
    cancel: () => { stop(); left.abort(); },
  });
  return new Response(stream, { headers: { ...SSE_HEADERS, "X-Accel-Buffering": "no" } });
});

/** `{ "text": "ls\r" }` types, `{ "size": { "cols": 120, "rows": 30 } }` says how big the window is now. */
export const POST = (request: Request, { params }: RouteContext<"/api/agent/terminals/[id]">) => forPerson(request, async (person) => {
  const terminal = await theirs(request, params, person);
  if (terminal instanceof Response) return terminal;
  const { text, size } = await bodyOf(request, 1_000_000) as { text?: unknown; size?: { cols?: unknown; rows?: unknown } };
  if (size) resizeTerminal(terminal.id, Number(size.cols), Number(size.rows));
  if (typeof text === "string") typeInto(terminal.id, text);
  return answer({});
});

/** Closing gives nothing away, so whoever opened it may always do that. */
export const DELETE = (request: Request, { params }: RouteContext<"/api/agent/terminals/[id]">) => forPerson(request, async (person) => {
  const terminal = terminalFor((await params).id, person.email);
  if (!terminal) throw new Refusal("This terminal is closed.", 404);
  await closeTerminal(terminal.id);
  return answer({});
});
