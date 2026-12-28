/**
 * The assistant as it really is, started from nothing: its engine, its closed
 * computer and its door, with Switchyard's own routes behind it. Only the model
 * is a pretend one. Takes four to eight minutes.
 *
 *   SWITCHYARD_LIVE_DOCKER=1 npx vitest run src/agent/lib/assistant/runtime.live.test.ts
 *
 * Run it before changing IMAGE in runtime.ts: the live line uses the inner
 * protocol of that version, and nobody promises that it stays as it is. It
 * needs a computer without an assistant, because it makes the same containers
 * and volumes as the real one, and removes them at the end.
 */
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Docker from "dockerode";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// Without Dokploy: a computer with no apps yet. Nothing is shown to an AI when the apps' passwords can't be read.
vi.mock("../dokploy", async (original) => ({ ...await original<object>(), hasSystemCredentials: () => true, withSystemSession: (work: () => unknown) => work() }));
vi.mock("../gateway/workspace", async (original) => ({ ...await original<object>(), systemWorkspace: async () => ({ projects: [], services: [] }) }));
import { POST as answerTools } from "@/app/api/agent/door/mcp/route";
import { POST as think } from "@/app/api/agent/door/model/[...path]/route";
import { boxState, removeBox, removeVolume, runInBox } from "../containers";
import { listActivity } from "../core/activity";
import { closeDb } from "../core/db";
import { jobEnd } from "../core/jobs";
import { changeSettings, getSettings } from "../core/settings";
import type { Message } from "../core/types";
import { addTools } from "../gateway/registry";
import type { Tool } from "../gateway/types";
import { changeAssistant } from "./change";
import { listConversations, listMessages, setEngineRef } from "./conversations";
import { addFile, MOST_ADDED } from "./added";
import { ask, startEngine, stopAnswer } from "./engine";
import { ASSISTANT, ASSISTANT_USER, DOOR } from "./home";
import { removeAssistant } from "./remove";
import { CODER_PROXY_VOLUME, DATA_VOLUME, HELPER_VOLUME, HOME_VOLUME, refreshTools, restartAssistant, sendAssistantHome } from "./runtime";

// ---- the pretend model --------------------------------------------------------------------------------------------

type Said = { role: string; content?: unknown; tool_calls?: unknown[] };
interface Question { messages: Said[]; tools?: { function: { name: string } }[]; stream?: boolean }
/** What it does next: say something, or use a tool. It only hears the short names of Switchyard's tools. */
type Move = { say: string } | { use: string; with?: object } | { wait: number };

/** The pictures in a message, as they arrive at the model. */
const picturesIn = ({ content }: Said): Buffer[] =>
  Array.isArray(content) ? content.flatMap(({ image_url }: { image_url?: { url: string } }) => (image_url ? [Buffer.from(image_url.url.split(",")[1] ?? "", "base64")] : [])) : [];

const textOf = ({ content }: Said): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((part: { text?: string }) => part.text ?? "").join("\n") : "";

/** What came back from the tools since the last question. */
const results = (messages: Said[]): string[] => messages.slice(messages.findLastIndex(({ role }) => role === "user") + 1).filter(({ role }) => role === "tool").map(textOf);

function next({ messages }: Question): Move {
  const question = textOf(messages.findLast(({ role }) => role === "user")!);
  const seen = results(messages);
  const [last = ""] = seen.slice(-1);
  if (question.includes("what did I say first")) return { say: messages.some((one) => one.role === "user" && textOf(one).includes("closed box")) ? "You asked about the closed box." : "I don't know." };
  if (question.includes("switched on for the very first time")) return seen.length ? { say: `Hello! The lamp is ${last.includes("LAMP IS OFF") ? "off" : "lost"}.` } : { use: "look_at_lamp" };
  if (question.includes("closed box")) return seen.length ? { say: last } : { use: "terminal", with: { command: "id -u; hostname; (echo > /dev/tcp/1.1.1.1/443) 2>&1 | tail -1; curl -sS -m 20 https://example.com 2>&1 | tail -1; touch /etc/x 2>&1" } };
  if (question.includes("ring the bell")) return seen.length ? { say: last } : { use: "ring_bell" };
  if (question.includes("think for long")) return { wait: 60_000 };
  if (question.includes("on this photo")) return { say: `I see ${picturesIn(messages.findLast(({ role }) => role === "user")!).length} photo.` };
  return { say: `You said: ${question}` };
}

const asked: Question[] = [];

const model: RequestListener = async (req, res) => {
  let raw = "";
  for await (const piece of req) raw += piece;
  if (req.method !== "POST") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "pretend" }] }));
  const question = JSON.parse(raw) as Question;
  asked.push(question);
  const move = next(question);
  if ("wait" in move) return void setTimeout(() => res.destroy(), move.wait).unref();
  const base = { id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "pretend" };
  const send = (delta: object, finish_reason: string | null = null) => res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  if (!question.stream) {
    return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "say" in move ? move.say : "" }, finish_reason: "stop" }] }));
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  if ("say" in move) for (const word of move.say.match(/\s*\S+/g) ?? []) send({ content: word });
  else send({ tool_calls: [{ index: 0, id: `call_${asked.length}`, type: "function", function: { name: move.use, arguments: JSON.stringify(move.with ?? {}) } }] });
  send({}, "say" in move ? "stop" : "tool_calls");
  res.end("data: [DONE]\n\n");
};

// ---- Switchyard's side --------------------------------------------------------------------------------------------

/** The two routes that the door leads to, without the rest of Next. */
const switchyard: RequestListener = async (req, res) => {
  const { pathname, href } = new URL(req.url ?? "/", "http://switchyard");
  const gone = new AbortController();
  res.on("close", () => gone.abort());
  const request = new Request(href, {
    method: req.method, headers: req.headers as Record<string, string>, signal: gone.signal,
    ...(req.method === "GET" || req.method === "HEAD" ? {} : { body: Readable.toWeb(req) as unknown as BodyInit, duplex: "half" }),
  });
  const modelPrefix = "/api/agent/door/model/";
  const answer = pathname === "/api/agent/door/mcp" ? await answerTools(request)
    : pathname.startsWith(modelPrefix) ? await think(request, { params: Promise.resolve({ path: pathname.slice(modelPrefix.length).split("/") }) })
      : new Response(null, { status: 404 });
  res.writeHead(answer.status, Object.fromEntries(answer.headers));
  if (answer.body) Readable.fromWeb(answer.body as ReadableStream).on("error", () => res.destroy()).pipe(res);
  else res.end();
};

const lamp = (name: string, text: string): Tool => ({
  name, title: `Use ${name}`, description: "For the test.", input: { type: "object", properties: {} }, risk: "look",
  doing: () => `Using ${name}`, run: async () => ({ ok: true, text, summary: `Used ${name}` }),
});
let tools = [lamp("look_at_lamp", "THE LAMP IS OFF")];

/** A photo of 12 megapixels, held upright, with the name of the phone in it. */
const PHOTO = `
import sys
from PIL import Image
exif = Image.Exif(); exif[0x0112] = 6; exif[0x010f] = "SamsPhone"
Image.effect_noise((4000, 3000), 60).convert("RGB").save(sys.stdout.buffer, "JPEG", exif=exif)
`;

const servers: Server[] = [];
async function serve(listener: RequestListener): Promise<number> {
  const server = createServer(listener);
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "0.0.0.0", done));
  return (server.address() as AddressInfo).port;
}

const lastAnswer = (conversationId: string): Message => listMessages(conversationId).findLast(({ role }) => role === "assistant")!;
/** Waits until the last answer is finished. */
async function answered(conversationId: string, seconds = 90): Promise<Message> {
  await vi.waitFor(() => expect(lastAnswer(conversationId)?.status).not.toBe("streaming"), { timeout: seconds * 1000, interval: 200 });
  return lastAnswer(conversationId);
}
const talk = async (text: string, conversationId: string | null = null) => (await ask({ conversationId, text, source: "chat" })).id;

describe.runIf(process.env.SWITCHYARD_LIVE_DOCKER === "1")("the assistant with its real engine", () => {
  let mine = false;

  beforeAll(async () => {
    const { Volumes } = await new Docker().listVolumes();
    // Also one that is only switched off: its memory is in there, and this test removes it at the end.
    if (await boxState(ASSISTANT) || await boxState(DOOR) || Volumes.some(({ Name }) => [DATA_VOLUME, HELPER_VOLUME, HOME_VOLUME, CODER_PROXY_VOLUME].includes(Name))) {
      throw new Error("This computer has an assistant already. Run this test somewhere else: it would take its place.");
    }
    mine = true;
    vi.stubEnv("SWITCHYARD_SESSION_SECRET", "only-for-this-test-0123456789abcdef");
    vi.stubEnv("PORT", String(await serve(switchyard)));
    addTools("live", () => tools);
    const sees = { model: "pretend", name: "Pretend", contextLength: 128_000, maxOutput: null, vision: true, price: null };
    changeSettings("brain", { id: "custom", model: "pretend", url: `http://127.0.0.1:${await serve(model)}/v1`, choices: { custom: sees } });
    changeSettings("assistant", { on: true, name: "Edith", ownerName: "Sam" });
    startEngine();
  });

  afterAll(async () => {
    for (const server of servers) { server.closeAllConnections(); server.close(); }
    if (!mine) return;
    changeSettings("assistant", { on: false });
    await sendAssistantHome();
    for (const name of [ASSISTANT, DOOR]) await removeBox(name);
    for (const name of [DATA_VOLUME, HELPER_VOLUME, HOME_VOLUME, CODER_PROXY_VOLUME]) await removeVolume(name);
    await new Docker().getNetwork(ASSISTANT).remove();
    closeDb();
    vi.unstubAllEnvs();
  }, 90_000);

  it("wakes up, looks around with Switchyard's tools, and says hello by itself", async () => {
    await vi.waitFor(() => expect(listConversations()).toHaveLength(1), { timeout: 280_000, interval: 500 });
    const [{ id, title }] = listConversations();
    expect(title).toBe("Hello");
    const answer = await answered(id);
    expect(answer).toMatchObject({ status: "done", content: "Hello! The lamp is off." });
    expect(answer.steps).toEqual([expect.objectContaining({ title: "Used look_at_lamp", state: "done" })]);
    const [{ messages, tools: offered = [] }] = asked;
    // It knows who it is, and has nothing that its box can't give it.
    expect(textOf(messages[0])).toContain("Edith");
    const names = offered.map((one) => one.function.name);
    expect(names).toEqual(expect.arrayContaining(["terminal", "look_at_lamp", "list_apps"]));
    // The owner controls saved notes in Switchyard. Hermes cannot write or search them itself.
    expect(names).not.toContain("memory");
    expect(names).not.toContain("session_search");
  }, 400_000);

  let conversation = "";
  it("works in a computer of its own that leads nowhere", async () => {
    conversation = await talk("Look at your closed box [case-91f23]");
    const { content, steps } = await answered(conversation);
    expect(content).toContain(String(ASSISTANT_USER));
    expect(content).toContain("Network is unreachable");
    expect(content).toMatch(/CONNECT tunnel failed, response 403/);
    expect(content).toContain("Read-only file system");
    expect(steps).toHaveLength(1);
    expect((await runInBox(ASSISTANT, ["sh", "-c", "env; cat /etc/hermes/.env"], { user: String(ASSISTANT_USER) })).out).not.toMatch(/SWITCHYARD_SESSION_SECRET|DOKPLOY/);
  }, 120_000);

  it("gets a new tool while a conversation is open", async () => {
    tools = [...tools, lamp("ring_bell", "THE BELL RANG")];
    await refreshTools();
    await talk("Please ring the bell", conversation);
    expect((await answered(conversation)).content).toContain("THE BELL RANG");
  }, 120_000);

  it("stops at once when the owner says so, and listens again", async () => {
    await talk("Please think for long", conversation);
    await vi.waitFor(() => expect(textOf(asked.at(-1)!.messages.at(-1)!)).toContain("think for long"), { timeout: 30_000 });
    await stopAnswer(conversation);
    expect(lastAnswer(conversation).status).toBe("stopped");
    await talk("Still there?", conversation);
    expect((await answered(conversation)).content).toContain("Still there?");
  }, 120_000);

  it("sees a photo that the owner adds, small and without the place where it was taken", async () => {
    vi.stubEnv("SWITCHYARD_DATA_DIR", mkdtempSync(path.join(tmpdir(), "live-")));
    // A 12 MP JPEG can exceed the shell output cap. Capture up to the actual attachment limit.
    const { bytes: photo, code } = await runInBox(ASSISTANT, ["python3", "-I", "-c", PHOTO], {
      user: String(ASSISTANT_USER), most: MOST_ADDED,
    });
    expect(code).toBe(0);
    expect(photo.subarray(-2).toString("hex")).toBe("ffd9");
    expect(photo.includes("SamsPhone")).toBe(true);
    const { name } = await addFile("cake.jpg", photo);
    await talk(`What is on this photo?\n[Added file: ${name}]`, conversation);
    expect((await answered(conversation)).content).toBe("I see 1 photo.");
    const [seen] = picturesIn(asked.at(-1)!.messages.findLast(({ role }) => role === "user")!);
    expect(seen.subarray(0, 3).toString("hex")).toBe("ffd8ff");
    expect(seen.length).toBeLessThan(photo.length);
    expect(seen.includes("SamsPhone")).toBe(false);
  }, 120_000);

  it("remembers the conversation after a restart, and hears it again when its notes are gone", async () => {
    await restartAssistant();
    await talk("And what did I say first?", conversation);
    expect((await answered(conversation)).content).toBe("You asked about the closed box.");
    setEngineRef(conversation, "20260101_000000_nobody");
    // Switchyard is restarted, too.
    (globalThis as unknown as { __switchyardEngine: { talks: Map<string, unknown> } }).__switchyardEngine.talks.clear();
    await talk("Once more, what did I say first?", conversation);
    expect((await answered(conversation)).content).toBe("You asked about the closed box.");
    const restored = textOf(asked.at(-1)!.messages.findLast(({ role }) => role === "user")!);
    expect(restored).toContain("Owner: Look at your closed box [case-91f23]");
    expect(restored).toContain("Once more, what did I say first?");
  }, 240_000);

  it("is removed for good while it is busy, and knows nothing of before when it is switched on again", async () => {
    const docker = new Docker();
    // Somebody else uses its programs as well. So they stay, and don't have to be fetched twice for this test.
    const other = await docker.createContainer({ name: "lab-uses-its-programs", Image: (await boxState(ASSISTANT))!.image });
    try {
      await talk("Please think for long", conversation);
      await vi.waitFor(() => expect(textOf(asked.at(-1)!.messages.at(-1)!)).toContain("think for long"), { timeout: 30_000 });
      expect(await jobEnd(removeAssistant().id)).toMatchObject({ state: "done", note: "Edith is gone. Its programs are still on this computer, because something else uses them" });

      expect([await boxState(ASSISTANT), await boxState(DOOR)]).toEqual([null, null]);
      const { Volumes } = await docker.listVolumes();
      expect(Volumes.filter(({ Name }) => [DATA_VOLUME, HELPER_VOLUME, HOME_VOLUME, CODER_PROXY_VOLUME].includes(Name))).toEqual([]);
      await expect(docker.getNetwork(ASSISTANT).inspect()).rejects.toThrow("not found");
      expect(listConversations()).toEqual([]);
      expect(getSettings("brain")).toMatchObject({ id: "custom", model: "pretend" });
      expect(listActivity({ limit: 1 })[0]).toMatchObject({ action: "assistant.remove", result: "done" });

      asked.length = 0;
      await changeAssistant({ on: true, name: "Ada", ownerName: "Sam" });
      await vi.waitFor(() => expect(listConversations()).toHaveLength(1), { timeout: 280_000, interval: 500 });
      const [{ id }] = listConversations();
      expect((await answered(id)).content).toBe("Hello! The lamp is off.");
      expect(textOf(asked[0].messages[0])).toContain("Ada");
      await talk("And what did I say first?", id);
      expect((await answered(id)).content).toBe("I don't know.");
      // The shared description of the sandbox itself also uses the words "closed box".
      expect(JSON.stringify(asked)).not.toMatch(/Edith|case-91f23|Look at your closed box|You asked about the closed box/i);
      const dialogue = asked.flatMap(({ messages }) => messages.filter(({ role }) => role !== "system"));
      expect(JSON.stringify(dialogue)).not.toMatch(/closed box/i);
    } finally {
      // The image declares its own anonymous data volume for this test container.
      await other.remove({ force: true, v: true });
    }
  }, 500_000);
});
