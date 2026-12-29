/** Questions of Switchyard's own: to try a brain before it is used, and to let it read before anybody asks. */
import "server-only";
import type { Brain, Upstream } from "./brain";
import { fit, shortNames } from "./dialects";
import type { ToolText } from "./first-words";
import { counter, countWords, recordUsage, usedIn } from "./usage";
import { linesOf, open, textOf } from "./web";

export interface Said {
  /** The tools it wants to use, in order. */
  calls: { name: string; input: string }[];
  text: string;
  /** Tokens it read for the first time, and wrote. */
  read: number;
  wrote: number;
  /** Until its first word, and altogether. */
  readMs: number;
  ms: number;
}

/** The message is what the brain itself said. */
export class Refused extends Error {
  constructor(readonly status: number, said: string) { super(said); }
}

interface Piece {
  type?: string; message?: unknown; code?: unknown; error?: unknown; response?: { error?: unknown } | null;
  choices?: { delta?: { content?: string | null; tool_calls?: { index?: number; function?: { name?: string; arguments?: string } }[] } }[];
}

/** Brains can also change their mind in the middle of an answer. Their own words, or null. */
export function errorIn(piece: Piece | null): string | null {
  const error = piece?.error ?? piece?.response?.error ?? (piece?.type === "error" ? { message: piece.message, code: piece.code } : null);
  return error ? JSON.stringify({ error }) : null;
}

type Question = Record<string, unknown>;

/** To one that speaks the common way. */
export async function say(to: Partial<Upstream> & { url: string }, body: Question, signal?: AbortSignal): Promise<Said> {
  const began = Date.now();
  const answer = await open(`${to.url}/chat/completions`, { body: shortNames({ ...body, stream: true, stream_options: { include_usage: true } }), headers: to.headers, own: to.own, signal });
  if (answer.statusCode !== 200) throw new Refused(answer.statusCode ?? 502, (await textOf(answer)).slice(0, 2_000));
  const calls: Said["calls"] = [];
  const count = counter();
  let text = "";
  let readMs = 0;
  for await (const line of linesOf(answer)) {
    if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
    const piece = JSON.parse(line.slice(5)) as Piece;
    const error = errorIn(piece);
    if (error) throw new Refused(500, error);
    countWords(count, piece);
    if (!piece.choices?.length) continue;
    readMs ||= Date.now() - began;
    for (const { delta } of piece.choices) {
      text += delta?.content ?? "";
      for (const { index = 0, function: part } of delta?.tool_calls ?? []) {
        const call = (calls[index] ??= { name: "", input: "" });
        call.name += part?.name ?? "";
        call.input += part?.arguments ?? "";
      }
    }
  }
  const { fresh, output } = usedIn(count, JSON.stringify(body).length);
  return { calls: calls.filter(Boolean), text, read: fresh, wrote: output, readMs, ms: Date.now() - began };
}

const QUESTIONS = ["What is running on my computer?", "Show me the list of my apps."];

/** Whether it can use one of Switchyard's tools at all: how that went, or null. `most`: how long it may write, in tokens. */
export async function usesTool(tools: readonly ToolText[], most: number, ask: (body: Question) => Promise<Said>): Promise<Said | null> {
  const tool = tools.find((one) => one.function.name.endsWith("__list_apps"));
  if (!tool) throw new Error("There is no tool to try it with.");
  for (const question of QUESTIONS) {
    const said = await ask({
      messages: [{ role: "system", content: "You look after the apps on this computer. Use a tool when you need facts." }, { role: "user", content: question }], tools: [tool], max_tokens: most,
    });
    if (said.calls[0]?.name === "list_apps") return said;
  }
  return null;
}

const HELLO = [{ role: "user", content: "Hi" }];
const SMALLEST: Record<Brain["speaks"], { at: string; body: Question }> = {
  chat: { at: "/chat/completions", body: { messages: HELLO, max_tokens: 16 } },
  anthropic: { at: "/v1/messages", body: { messages: HELLO, max_tokens: 16 } },
  responses: { at: "/responses", body: { input: "Hi", max_output_tokens: 16 } },
  codex: { at: "/responses", body: { instructions: "Answer with one word.", input: "Hi" } },
};

/** The smallest question there is, in the way this brain speaks: only an answer shows that there is money left, and that this model may be asked. */
export async function knock(brain: Brain, { url, headers, own }: Upstream): Promise<void> {
  const { at, body } = SMALLEST[brain.speaks];
  const began = Date.now();
  const answer = await open(url + at, { body: fit(brain, { ...body, stream: true }, null), headers, own, timeoutMs: 60_000 });
  if (answer.statusCode !== 200) throw new Refused(answer.statusCode ?? 502, (await textOf(answer)).slice(0, 5_000));
  const count = counter();
  for await (const line of linesOf(answer)) {
    if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
    const piece = JSON.parse(line.slice(5)) as Piece;
    const error = errorIn(piece);
    if (error) throw new Refused(500, error);
    countWords(count, piece);
  }
  recordUsage(brain, count, 2, Date.now() - began, true);
}
