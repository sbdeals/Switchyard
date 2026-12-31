/**
 * Every question to a brain goes through here, so the assistant never has a
 * key, can't choose a dearer model, and everything is counted.
 */
import "server-only";
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { includeSavedNotes } from "../assistant/memory-context";
import { Refusal } from "../core/route";
import { getSettings } from "../core/settings";
import { redactErrorMessage } from "../error-redaction";
import { coverVariables } from "../gateway/cover";
import { asBrain, brainOf, chosenBrain, upstreamOf, type Brain, type Upstream } from "./brain";
import { COMPANIES, costOf, dearest, isCompany, knownModel, whyNot, within, type Why } from "./clouds";
import { fit, longNames, rewriting } from "./dialects";
import { ENGINES } from "./engines";
import { known, type ToolText } from "./first-words";
import { hasRead, localReady, newLetters, readingMs, readsHere, whyItFailed, wordsReadAhead, type Part } from "./local";
import { hintsFor, wordsAfterNo } from "./hints";
import { pairedModel } from "./peer";
import { PEER_PREFIX, relayName } from "./relay-name";
import { planWay, whyPlanNot } from "./plan";
import { errorIn } from "./say";
import { brainState, clearProblem, noteProblem, question, type Asked } from "./state";
import type { ActiveBrain } from "./types";
import { counter, countWords, recordUsage, spentThisMonth } from "./usage";
import { open } from "./web";

type Speaks = ActiveBrain["speaks"];
type Body = Record<string, unknown>;
interface Message { role?: string; content?: unknown }

/** The door's paths, and what they are called at the brain. `counts`: nothing is answered there, only counted. */
const PATHS = new Map<string, { speaks: Speaks; at: string; counts?: true }>([
  ["v1/chat/completions", { speaks: "chat", at: "/chat/completions" }],
  ["v1/responses", { speaks: "responses", at: "/responses" }],
  ["codex/responses", { speaks: "codex", at: "/responses" }],
  ...["anthropic/", ""].flatMap((start) => [
    [`${start}v1/messages`, { speaks: "anthropic", at: "/v1/messages" }] as const,
    [`${start}v1/messages/count_tokens`, { speaks: "anthropic", at: "/v1/messages/count_tokens", counts: true }] as const,
  ]),
]);

const BIGGEST = 40_000_000;
const LONGEST_REFUSAL = 20_000;
/** An answer that a brain has begun is finished by it, also when another one was chosen since. */
const FINISHES_WITHIN_MS = 15 * 60_000;
/** Brains outside send a sign of life every few seconds. */
const SILENT_MS = 5 * 60_000;
/** In tokens: no use in asking for less, and what an answer usually needs at most. */
const LEAST_ANSWER = 1_000;
const USUAL_ANSWER = 8_000;
const HINTS_KEPT = 2_000;
/** A picture is letters, too, but a brain takes it for about as much as this. */
const PICTURE = "x".repeat(5_000);

interface Shared { last: Brain | null; formers: { brain: Brain; until: number }[]; /** Millionths of a dollar that questions on their way may cost. */ reserved: Set<{ cost: number }>; /** Of what was said, by the hash of everything up to there. */ hints: Map<string, string> }
const g = globalThis as unknown as { __switchyardRelay?: Shared };
const fresh = (): Shared => ({ last: null, formers: [], reserved: new Set(), hints: new Map() });
const shared = (g.__switchyardRelay ??= fresh());

/** Why it isn't passed on. `until`: how long the chosen brain stays like this. 0: it isn't about that one, or it may well work the next time. */
class No extends Error {
  constructor(readonly status: number, readonly code: string, text: string, /** See noteProblem. */ readonly until: number | null = null) { super(text); }
}

/** The assistant's engine reads the sentence, too: some of a brain's own words tell it to shorten a conversation. */
function refuse(status: number, code: string, text: string, headers: Record<string, string> = {}): Response {
  return Response.json({ type: "error", error: { message: text, type: code, code } }, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

export async function think(request: Request, path: string, assistant = false): Promise<Response> {
  if (request.method === "GET" && path === "v1/models") {
    const brain = chosenBrain();
    return Response.json({ object: "list", data: brain ? [{ id: relayName(brain), object: "model", owned_by: "switchyard", context_length: brain.contextLength }] : [] });
  }
  const way = request.method !== "POST" ? undefined
    : !assistant && /^v1\/custom\/[a-f0-9]{64}\/responses$/.test(path) ? { speaks: "responses" as const, at: "/responses", customPath: path }
    : PATHS.get(path);
  if (!way) return refuse(404, "not_found", "There is nothing here.");
  const text = await request.text();
  if (text.length > BIGGEST) return refuse(413, "too_big", "That was too much for one question.");
  let body: Body | null = null;
  try { body = JSON.parse(text) as Body; } catch { /* below */ }
  if (!body || typeof body !== "object" || Array.isArray(body)) return refuse(400, "failed", "This is not JSON.");
  try {
    // The signed-in coding helpers can borrow a model, never the owner's notes.
    const notes = assistant ? includeSavedNotes(body) : 0;
    return await pass(request, way, body, text.replace(/[\w+/=]{2000,}/g, PICTURE).length + notes);
  } catch (error) {
    if (request.signal.aborted) return new Response(null, { status: 499 });
    if (!(error instanceof No)) {
      console.error("[brain]", redactErrorMessage(error, "failed"));
      return refuse(500, "failed", "Switchyard had a problem with this question.");
    }
    noteProblem(error.message, error.until);
    return refuse(error.status, error.code, error.message);
  }
}

// ---- who answers --------------------------------------------------------------------------------------------------

const same = (a: Brain | null, b: Brain | null) => a?.id === b?.id && a?.model === b?.model && a?.peerId === b?.peerId;

/** Who may still have an answer to finish. */
function formersOf(active: Brain | null): Brain[] {
  if (!same(shared.last, active)) {
    if (shared.last) shared.formers.push({ brain: shared.last, until: Date.now() + FINISHES_WITHIN_MS });
    shared.last = active;
  }
  shared.formers = shared.formers.filter(({ brain, until }) => until > Date.now() && !same(brain, active));
  return shared.formers.map(({ brain }) => brain);
}

/**
 * A question names the model that was chosen when the answer began. `model`
 * only helps to find out whose answer it is: who is asked is up to the owner.
 */
function whoAnswers(speaks: Speaks, model: unknown): Brain {
  const active = chosenBrain();
  const former = formersOf(active).findLast((one) => one.speaks === speaks && relayName(one) === model);
  if (typeof model === "string" && model.startsWith(PEER_PREFIX)) {
    if (active?.id !== "peer" || active.speaks !== speaks || relayName(active) !== model) throw changed(active);
    return active;
  }
  if (active?.id === "peer" && model !== undefined && speaks === "chat") throw changed(active);
  if (former) {
    if (!active || former.local !== active.local) throw changed(active);
    if (former.id === "peer" || active?.id === "peer") throw changed(active);
    return former.local ? active : former;
  }
  if (active?.speaks === speaks) return named(active, model);
  // Programs that work in the assistant's computer speak to their own company, whatever the assistant thinks with.
  const company = speaks === "anthropic" ? "anthropic" : speaks === "responses" ? "openai" : null;
  if (!company) throw active ? changed(active) : new No(409, "no_brain", getSettings("brain").private ? brainState().text : "No brain is chosen yet. Choose one under Brain.");
  if (speaks === "responses" && active?.speaks === "codex") return active;
  const { name } = COMPANIES[company];
  if (active?.local || getSettings("brain").private) throw new No(409, "stays_here", `Everything stays on this computer right now, so ${within(name)} can't be asked. That can be changed under Brain.`);
  const theirs = brainOf(company);
  if (!theirs || !upstreamOf(theirs)) throw noKey(name);
  return named(theirs, model);
}

const changed = (active: Brain | null) => new No(409, "changed", active ? `You changed the brain while this was being answered. Ask again, and ${active.label} goes on from here.` : brainState().text);
const noKey = (name: string, until: number | null = null) => new No(401, "no_key", `There is no key for ${within(name)} yet. Enter one under Brain.`, until);

/** A program may take a cheaper model of the same company for small jobs, but never a dearer one, or one nobody knows here. */
function named(brain: Brain, model: unknown): Brain {
  if (typeof model !== "string" || model === brain.model || !isCompany(brain.id) || !brain.price) return brain;
  const other = knownModel(brain.id, model);
  const most = other?.price?.long ?? other?.price;
  const { input, output, cached } = brain.price;
  return other && most && most.input <= input && most.output <= output && most.cached <= cached ? asBrain(brain.id, { ...other, model }) : brain;
}

// ---- money --------------------------------------------------------------------------------------------------------

const usedUp = (limit: number) => `Your limit of $${limit} for this month is used up. Raise it under Brain, or switch to a model on this computer.`;
const nextMonth = () => { const now = new Date(); return new Date(now.getFullYear(), now.getMonth() + 1, 1).getTime(); };

/**
 * How long the answer may be so that the owner's limit holds, in tokens. What
 * this question may cost is put aside, so that others can't spend it, too.
 */
function putAside(brain: Brain, letters: number): { most: number | null; back(): void } {
  const { monthlyLimit } = getSettings("brain");
  const price = brain.local ? null : brain.price ?? dearest(brain.id);
  if (monthlyLimit === null || !price) return { most: null, back() {} };
  const left = monthlyLimit * 1_000_000 - spentThisMonth() - [...shared.reserved].reduce((sum, { cost }) => sum + cost, 0);
  if (left <= 0) throw new No(402, "limit", usedUp(monthlyLimit), nextMonth());
  // A little too much rather than too little: as if there were a token in every three letters, and all of them were new and stored for the next question.
  const reads = { fresh: 0, cached: 0, kept: Math.ceil(letters / 3), keptLong: 0, output: 0 };
  const cost = (output: number) => costOf(price, { ...reads, output });
  const most = Math.floor((left - cost(0)) / (cost(1_000_000) - cost(0)) * 1_000_000);
  if (most < LEAST_ANSWER) throw new No(402, "limit", `The next question could cost more than what is left of your limit of $${monthlyLimit} for this month. Raise it under Brain, or switch to a model on this computer.`, nextMonth());
  const mine = { cost: cost(Math.min(most, USUAL_ANSWER)) };
  shared.reserved.add(mine);
  return { most, back: () => void shared.reserved.delete(mine) };
}

// ---- passing it on ------------------------------------------------------------------------------------------------

async function pass(request: Request, { speaks, at, counts, customPath }: { speaks: Speaks; at: string; counts?: true; customPath?: string }, body: Body, letters: number): Promise<Response> {
  // Only the selected server and model can answer the helper. Never fall back to a company key.
  let brain: Brain;
  if (customPath) {
    const active = chosenBrain();
    if (!active?.responsesPath || customPath !== `${active.responsesPath}/responses` || body.model !== active.model) throw changed(active);
    brain = { ...active, speaks: "responses" };
  } else brain = whoAnswers(speaks, body.model);
  const isActive = same(brain, chosenBrain());
  const words = brain.local && brain.options.hints && speaks === "chat" && Array.isArray(body.tools) ? wordsAfterNo((body.messages ?? []) as Message[]) : null;
  if (words) return said(words, brain, body.stream === true);
  const stop = new AbortController();
  const signal = AbortSignal.any([request.signal, stop.signal]);
  const asked = question(brain, () => stop.abort(), isActive && !counts);
  const began = Date.now();
  let aside: ReturnType<typeof putAside> | null = null;
  const end = () => { asked.end(); aside?.back(); };
  try {
    const parts = brain.local ? partsOf(body) : [];
    if (brain.local) {
      await localReady(parts[0].hash, signal);
      // The owner may have chosen another one while this question was waiting for its turn. It never goes outside with that.
      brain = whoAnswers(speaks, body.model);
      if (!brain.local) throw changed(brain);
      const reading = readingMs(newLetters(parts), readsHere());
      asked.reads(reading && Date.now() + reading);
    }
    aside = putAside(brain, letters);
    const question = fit(brain, body, aside.most);
    if (brain.local && brain.options.hints && question.tools) question.messages = await withHints(question.messages as Message[], parts);
    if (counts) for (const field of ["max_tokens", "stream", "stop_sequences", "output_config"]) delete question[field];
    const { answer, key } = await send(brain, at, question, request.headers, signal);
    const status = answer.statusCode ?? 502;
    if (status >= 300) { try { return await refused(brain, answer, status, isActive, key); } finally { end(); } }
    if (counts) answer.once("close", end);
    else readAlong(brain, answer, { asked, letters, began, parts, isActive, signal, end });
    const content = answer.headers["content-type"] ?? "application/json";
    const type = brain.id !== "peer" ? content : content.includes("event-stream") ? "text/event-stream" : "application/json";
    // Whoever asked for pieces gets them as they come. Not every server at home says that it sends some.
    const heard = (Readable.toWeb(answer) as ReadableStream<Uint8Array>).pipeThrough(withoutKey(key, question.stream === true || type.includes("event-stream"), brain.id === "peer"));
    return new Response(speaks === "chat" ? heard.pipeThrough(longNames(body.tools)) : heard, { status, headers: { "Content-Type": type, "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" } });
  } catch (error) {
    end();
    if (request.signal.aborted) throw error;
    if (error instanceof No) throw isActive ? error : new No(error.status, error.code, error.message);
    // Private mode was switched on. Who would answer now is another question.
    if (stop.signal.aborted) { whoAnswers(speaks, body.model); throw new No(503, "changed", "The question was stopped."); }
    if (error instanceof Refusal) throw new No(error.status, error.status === 401 ? "auth" : "failed", error.message, isActive ? (error.status === 401 ? Infinity : 0) : null);
    if (brain.local) return noLuck(await whyItFailed(""), isActive);
    if (brain.id === "peer") throw new No(503, "unreachable", "Check the paired computer and its connection in Settings.", isActive ? 0 : null);
    console.error("[brain]", redactErrorMessage(error, "failed"));
    throw new No(503, "unreachable", `${nameOf(brain)} can't be reached right now. ${brain.id === "custom" ? "Is it switched on, and can this computer reach it?" : "Is this computer connected to the internet?"}`, isActive ? 0 : null);
  }
}

/** An answer of our own, in the form of one from a brain. */
function said(content: string, { model }: Brain, inPieces: boolean): Response {
  const [head, message] = [{ id: "chatcmpl-switchyard", created: Math.floor(Date.now() / 1000), model }, { role: "assistant", content }];
  const headers = { "Cache-Control": "no-store, no-transform" };
  if (!inPieces) return Response.json({ ...head, object: "chat.completion", choices: [{ index: 0, message, finish_reason: "stop" }] }, { headers });
  const pieces = [{ delta: message, finish_reason: null }, { delta: {}, finish_reason: "stop" }].map((piece) => JSON.stringify({ ...head, object: "chat.completion.chunk", choices: [{ index: 0, ...piece }] }));
  return new Response([...pieces, "[DONE]"].map((piece) => `data: ${piece}\n\n`).join(""), { headers: { ...headers, "Content-Type": "text/event-stream" } });
}

const nameOf = ({ id }: Brain): string => (isCompany(id) ? COMPANIES[id].name : id === "chatgpt" ? "ChatGPT" : id === "peer" ? "The paired computer" : "Your own server");

/** `key`: what it was shown, because some brains say it again when something is wrong. */
async function send(brain: Brain, at: string, question: Body, from: Headers, signal: AbortSignal): Promise<{ answer: IncomingMessage; key: string }> {
  const headers = Object.fromEntries(["accept", ...(brain.speaks === "anthropic" ? ["anthropic-version", "anthropic-beta"] : [])].flatMap((name) => { const value = from.get(name); return value ? [[name, value]] : []; }));
  const go = async ({ url, headers: more, own }: Upstream) => ({
    answer: await open(url + at, { body: question, headers: { ...headers, ...more }, own, signal, ...(brain.local ? {} : { silentMs: SILENT_MS }) }),
    key: (more["x-api-key"] ?? more.authorization ?? "").replace(/^Bearer /, ""),
  });
  if (brain.local) return go({ url: await ENGINES[brain.engine ?? "own"].chat(brain.model), headers: {} });
  if (brain.id === "peer") {
    if (!brain.peerId || at !== "/chat/completions") throw changed(chosenBrain());
    const way = await pairedModel(brain.peerId, brain.model);
    const active = chosenBrain();
    if (!same(brain, active)) throw changed(active);
    return go(way);
  }
  if (brain.id === "chatgpt") {
    const way = await planWay();
    const first = await go(way);
    if (first.answer.statusCode !== 401) return first;
    first.answer.destroy();
    return go(await planWay(way.papers));
  }
  const way = upstreamOf(brain);
  if (!way) throw noKey(nameOf(brain), Infinity);
  return go(way);
}

/** For a sentence about something that went wrong. */
const coverKey = (key: string) => { const cover = coverVariables([{ name: "API_KEY", value: key, origin: "secret" }], new Set()); return (said: string) => cover(said, "program"); };

/** Nobody behind the door may read the key, also not in the middle of an answer. */
function withoutKey(key: string, stream: boolean, alwaysCover = false): TransformStream<Uint8Array, Uint8Array> {
  const forms = [...new Set([key, JSON.stringify(key).slice(1, -1), encodeURIComponent(key)])].filter(Boolean);
  // A server at home that wants no key gets any word, such as "ollama". Outside of errors, the model may say that.
  const isWord = !alwaysCover && !/^(?=.*[a-z])(?=.*\d).{8}/i.test(key);
  const cover = coverKey(key);
  const line = (text: string): string => {
    if (!forms.some((form) => text.includes(form))) return text;
    const [start] = /^data:\s*/.exec(text) ?? [""];
    let piece: Parameters<typeof errorIn>[0] = null;
    try { piece = JSON.parse(text.slice(start.length)) as typeof piece; } catch { /* a comment, or the end */ }
    const clean = errorIn(piece) ? start + JSON.stringify(piece, (_, value: unknown) => (typeof value === "string" ? cover(value) : value)) : text;
    return isWord ? clean : forms.reduce((rest, form) => rest.replaceAll(form, "***"), clean);
  };
  return rewriting((text) => (stream ? text.split("\n").map(line).join("\n") : line(text)), !stream);
}

/** They stay as they were when it was said, whatever happens to the apps. With other words in it, the model would read all of it again. */
async function withHints(messages: Message[], parts: Part[]): Promise<Message[]> {
  const { hints } = shared;
  return Promise.all(messages.map(async (message, place) => {
    const { role, content } = message;
    if (role !== "user" || typeof content !== "string") return message;
    const { hash } = parts[place + parts.length - messages.length];
    if (!hints.has(hash)) hints.set(hash, await hintsFor(content));
    if (hints.size > HINTS_KEPT) hints.delete(hints.keys().next().value!);
    return { ...message, content: hints.get(hash) + content };
  }));
}

/** What a question consists of, by hashes of everything up to there: a conversation that goes on begins with the same ones. */
function partsOf(body: Body): Part[] {
  const messages = (Array.isArray(body.messages) ? body.messages : []) as Message[];
  const tools = (Array.isArray(body.tools) ? body.tools : []) as ToolText[];
  const system = messages[0]?.role === "system" && typeof messages[0].content === "string" ? messages[0].content : null;
  const words = known(system ?? "", tools);
  const rest = system === null ? messages : messages.slice(1);
  const ahead = wordsReadAhead();
  // What it reads ahead has to be exactly what the assistant begins with. After an update of its engine this may not be so any more.
  if (tools.length && rest.length === 1 && ahead && ahead.hash !== words.hash) {
    const from = [...ahead.system].findIndex((letter, place) => letter !== system?.[place]);
    console.warn(`[brain] A conversation began with other words than expected, ${from < 0 ? "in its tools" : `from letter ${from} on`}. Its first answer takes longer.`);
  }
  const parts: Part[] = [{ hash: words.hash, letters: (system ?? "").length + JSON.stringify(tools).length }];
  for (const message of rest) {
    const text = JSON.stringify(message);
    // What it said itself it doesn't have to read.
    parts.push({ hash: createHash("sha256").update(parts.at(-1)!.hash + text).digest("hex"), letters: message.role === "assistant" ? 0 : text.replace(/[\w+/=]{2000,}/g, PICTURE).length });
  }
  return parts;
}

/** Counts while the answer runs through, and notices how it ends. A piece that arrives in two parts is put together first. */
function readAlong(brain: Brain, answer: IncomingMessage, { asked, letters, began, parts, isActive, signal, end }: { asked: Asked; letters: number; began: number; parts: Part[]; isActive: boolean; signal: AbortSignal; end(): void }): void {
  const count = counter();
  const decoder = new StringDecoder("utf8");
  const stream = (answer.headers["content-type"] ?? "").includes("event-stream");
  let rest = "";
  let wrong: string | null = null;
  const read = (json: string) => {
    let piece: Parameters<typeof errorIn>[0];
    try { piece = JSON.parse(json) as typeof piece; } catch { return; }
    countWords(count, piece);
    wrong ??= errorIn(piece);
  };
  answer.on("data", (chunk: Buffer) => {
    asked.answers();
    rest += decoder.write(chunk);
    if (!stream) return;
    const lines = rest.split("\n");
    rest = lines.pop()!;
    for (const line of lines) if (line.startsWith("data:")) read(line.slice(5));
  });
  answer.once("close", () => {
    if (!stream) read(rest);
    const fine = answer.complete && wrong === null;
    recordUsage(brain, count, letters, Date.now() - began, fine);
    end();
    if (fine) {
      if (brain.local) hasRead(parts);
      if (isActive) clearProblem();
      const { monthlyLimit } = getSettings("brain");
      if (isActive && !brain.local && monthlyLimit !== null && spentThisMonth() >= monthlyLimit * 1_000_000) noteProblem(usedUp(monthlyLimit), nextMonth());
      return;
    }
    // It isn't the brain's fault when whoever asked doesn't want to hear the end.
    const brokeOff = !signal.aborted && (answer.errored as NodeJS.ErrnoException | null)?.code === "ECONNRESET";
    if (wrong !== null || (brokeOff && brain.local)) void explain(brain, 500, wrong ?? "", isActive);
    else if (brokeOff && isActive) noteProblem(`${brain.name} stopped in the middle of the answer.`, 0);
  });
}

/** Why it said no, for the owner. `said`: what it answered. */
async function explain(brain: Brain, status: number, said: string, isActive: boolean): Promise<Why> {
  const why: Why = brain.local ? { code: "failed", ...await whyItFailed(said) } : brain.id === "chatgpt" ? whyPlanNot(status, said) : whyNot(status, said, nameOf(brain));
  const text = why.code === "auth" && brain.id !== "chatgpt" ? `${why.text} Enter another one under Brain.` : why.text;
  if (isActive) noteProblem(text, why.until ?? (["auth", "billing", "region", "model_not_found"].includes(why.code) ? Infinity : why.code === "context_overflow" ? null : 0));
  return { ...why, text };
}

/** Of a model on this computer. */
function noLuck({ text, again }: { text: string; again: boolean }, isActive: boolean): Response {
  if (isActive) noteProblem(text, 0);
  return refuse(again ? 503 : 409, "failed", text);
}

/** What helps to know whether to try again, whatever number the brain gave. */
const STATUS: Record<string, number> = { auth: 401, billing: 402, region: 403, model_not_found: 404, rate_limit: 429, overloaded: 503 };

async function refused(brain: Brain, answer: IncomingMessage, status: number, isActive: boolean, key: string): Promise<Response> {
  if (brain.id === "peer") {
    answer.destroy();
    const text = status === 429 ? "The paired computer is busy. Try again in a moment."
      : status === 413 ? "This conversation is too long for the paired computer. Start a new one."
      : "The paired computer couldn't answer. Check its connection and model in Settings.";
    if (isActive) noteProblem(text, 0);
    return refuse(status >= 400 && status < 600 ? status : 502, "failed", text);
  }
  let said = "";
  answer.setEncoding("utf8");
  for await (const piece of answer) if ((said += piece).length > LONGEST_REFUSAL) break;
  const words = coverKey(key)(wordsIn(said));
  if (brain.local) return noLuck(await whyItFailed(words || said), isActive);
  const { code, text } = await explain(brain, status, said, isActive);
  if (status === 400 && code === "failed") console.error(`[brain] ${nameOf(brain)}:`, redactErrorMessage(new Error(words), "no reason given").slice(0, 300));
  const wait = answer.headers["retry-after"];
  // Where we know what it is, everybody reads our sentence. Otherwise its own words help the program that asked.
  const reason = code in STATUS ? text : redactErrorMessage(new Error(words || text), text).slice(0, 1_000);
  return refuse(STATUS[code] ?? status, code, reason, wait ? { "Retry-After": wait } : {});
}

/** The sentence in an answer that says no. */
function wordsIn(text: string): string {
  try {
    const { error, message, detail } = JSON.parse(text) as { error?: { message?: string } | string; message?: string; detail?: string };
    return (typeof error === "string" ? error : error?.message) ?? message ?? detail ?? "";
  } catch { return ""; }
}

/** For tests. */
export function forgetRelay(): void { Object.assign(shared, fresh()); }
