#!/usr/bin/env node
/**
 * Lets an assistant into Switchyard that can only start a program and talk to
 * it over standard input and output. Every line it writes goes to Switchyard
 * with its key, and every message that comes back goes to it.
 *
 *   SWITCHYARD_KEY  from Switchyard: Agent, Settings, Other assistants
 *   SWITCHYARD_URL  where Switchyard is, if not at http://localhost:3001
 *
 * Nothing is ever asked twice here: it may have been done the first time.
 */
const WHERE = process.env.SWITCHYARD_URL || "http://localhost:3001";
const KEY = process.env.SWITCHYARD_KEY?.trim();
const PLACE = URL.canParse(WHERE) ? new URL(WHERE) : null;
const local = PLACE && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(PLACE.hostname);

const problem = !/^swy_[\w-]{43}$/.test(KEY ?? "") ? "Enter a key from Agent, Settings, Other assistants in SWITCHYARD_KEY."
  : !PLACE || PLACE.username || PLACE.password || PLACE.pathname !== "/" || PLACE.search || PLACE.hash ||
    !(PLACE.protocol === "https:" || (local && PLACE.protocol === "http:"))
    ? "Use the HTTPS dashboard origin or a local address such as http://localhost:3001 for SWITCHYARD_URL."
  : null;
if (problem) console.error(problem);

/** Which of the programs with this key we are. Switchyard says so in its first answer. */
let session;
let protocolVersion;

const write = (message) => process.stdout.write(`${problem ? message : message.replaceAll(KEY, "***")}\n`);
process.stdout.on("error", () => process.exit());

/** Messages end with \n and with nothing else: a text in them can hold other kinds of line breaks. */
async function* linesOf(stream) {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of stream) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = lines.pop();
    yield* lines;
  }
  if (rest) yield rest;
}

const parsed = (text) => { try { return JSON.parse(text); } catch { return null; } };

/** Passes one message on and writes what comes back. Its own answer is what went wrong, if something did. */
async function ask(line, id, initializing) {
  if (problem) return problem;
  let res;
  try {
    res = await fetch(new URL("/api/agent/mcp", PLACE), {
      method: "POST", body: line, redirect: "manual",
      headers: {
        authorization: `Bearer ${KEY}`, "content-type": "application/json", accept: "application/json, text/event-stream",
        "user-agent": "switchyard-bridge",
        ...(!initializing && session ? { "mcp-session-id": session } : {}),
        ...(!initializing && protocolVersion ? { "mcp-protocol-version": protocolVersion } : {}),
      },
    });
  } catch (error) {
    return `Switchyard doesn't answer at ${PLACE.origin} (${error.cause?.code ?? "no connection"}). Is it running, and is SWITCHYARD_URL the right address?`;
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel();
    return "Switchyard redirected the connection. Check SWITCHYARD_URL.";
  }
  try {
    if (!res.headers.get("content-type")?.startsWith("text/event-stream")) {
      const text = await res.text();
      const body = parsed(text);
      if (res.status === 202) return null;
      if (initializing && body?.id === id && body?.result) {
        session = res.headers.get("mcp-session-id") ?? undefined;
        protocolVersion = body.result.protocolVersion;
      }
      if (body?.jsonrpc) return void write(JSON.stringify(body));
      return typeof body?.error === "string" ? body.error : `What answers at ${PLACE.origin} isn't Switchyard. Look at SWITCHYARD_URL.`;
    }
    let answered = false;
    for await (const part of linesOf(res.body)) {
      if (!part.startsWith("data: ")) continue;
      const message = part.slice("data: ".length);
      write(message);
      answered ||= parsed(message)?.id === id;
    }
    if (answered) return null;
  } catch { /* It was cut off, which is said below. */ }
  return "Switchyard stopped while this was running. Look whether it was done before you try again.";
}

async function pass(line) {
  const { id, method } = parsed(line) ?? {};
  const wrong = await ask(line, id, method === "initialize");
  if (wrong && id !== undefined) write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: wrong } }));
}

for await (const line of linesOf(process.stdin)) if (line.trim()) void pass(line);
