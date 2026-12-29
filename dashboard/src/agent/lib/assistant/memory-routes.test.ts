import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const test = vi.hoisted(() => ({ owner: true, sent: [] as string[] }));
vi.mock("../core/owner", () => ({
  ownerOrRefusal: async () => test.owner ? { name: "Sam", role: "owner" } : new Response(null, { status: 403 }),
}));
vi.mock("./forget", () => ({
  forgetConversation: async (id: string, keep: boolean) => deleteConversation(id, keep),
}));
vi.mock("../models/web", () => ({
  open: async (_url: string, { body }: { body: unknown }) => {
    test.sent.push(JSON.stringify(body));
    return Object.assign(Readable.from([Buffer.from('{"ok":true}')]), { headers: {}, complete: true, statusCode: 200 });
  },
}));
vi.mock("../models/plan", () => ({ planWay: async () => ({ url: "https://test.invalid", headers: {} }) }));

import * as notes from "@/app/api/agent/assistant/memory/route";
import * as note from "@/app/api/agent/assistant/memory/[id]/route";
import { DELETE as removeChat } from "@/app/api/agent/conversations/[id]/route";
import { GET as listChats } from "@/app/api/agent/conversations/route";
import { POST as relay } from "@/app/api/agent/door/model/[...path]/route";
import { closeDb } from "../core/db";
import { changeSettings, getSettings } from "../core/settings";
import { putSecret } from "../core/vault";
import { forgetRelay } from "../models/proxy";
import { createConversation, deleteConversation, getConversation } from "./conversations";
import { characterOf } from "./home";
import { memoryState } from "./memory";
import { tokenFor } from "./tokens";

const request = (method: string, body?: unknown, token?: string) => new Request("http://test.invalid/api/agent/", {
  method, body: JSON.stringify(body), headers: token ? { authorization: `Bearer ${token}` } : {},
});
const context = (id: string) => ({ params: Promise.resolve({ id }) });
const enable = (enabled: unknown) => notes.PATCH(request("PATCH", { enabled }));
const add = (conversationId?: string) => notes.POST(request("POST", { kind: "notes", text: "Sparrow", conversationId }));

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "private test fixture");
  vi.stubEnv("SWITCHYARD_DB", ":memory:");
  closeDb();
  forgetRelay();
  test.owner = true;
  test.sent.length = 0;
});
afterEach(() => { closeDb(); vi.unstubAllEnvs(); });

it("guards the memory API, validates consent separately, and requires confirmation to delete all", async () => {
  test.owner = false;
  expect((await notes.GET(request("GET"))).status).toBe(403);
  expect((await enable(true)).status).toBe(403);
  test.owner = true;
  expect((await add()).status).toBe(409);
  expect((await enable("false")).status).toBe(400);
  expect((await enable(true)).status).toBe(200);
  expect((await add()).status).toBe(200);
  const [saved] = memoryState().memories;
  await enable(false);
  expect((await note.PATCH(request("PATCH", { text: "Changed" }), context(saved.id))).status).toBe(409);
  expect((await notes.DELETE(request("DELETE", { clearAll: 1 }))).status).toBe(400);
  expect((await note.DELETE(request("DELETE"), context(saved.id))).status).toBe(200);
  expect(memoryState().memories).toHaveLength(0);
  await enable(true);
  await add();
  expect((await notes.DELETE(request("DELETE", { clearAll: true }))).status).toBe(200);
  expect(memoryState().memories).toHaveLength(0);
});

it("drops linked notes by default and accepts only an explicit boolean to keep them", async () => {
  await enable(true);
  const mine = createConversation();
  await add(mine.id);
  const conversations = await (await listChats(request("GET"))).json();
  expect(conversations).toMatchObject({ conversations: [{ id: mine.id, noteCount: 1 }] });
  expect(JSON.stringify(conversations)).not.toContain("Sparrow");
  expect((await removeChat(request("DELETE", { keepMemories: "yes" }), context(mine.id))).status).toBe(400);
  expect(getConversation(mine.id)).not.toBeNull();
  expect((await removeChat(request("DELETE"), context(mine.id))).status).toBe(200);
  expect(memoryState().memories).toHaveLength(0);
  const second = createConversation();
  await add(second.id);
  expect((await removeChat(request("DELETE", { keepMemories: true }), context(second.id))).status).toBe(200);
  expect(memoryState().memories).toEqual([{ id: expect.any(String), kind: "notes", text: "Sparrow" }]);
});

it("uses the same approved notes across providers, excluding helper tokens, disabled memory and deleted notes", async () => {
  const system = characterOf(getSettings("assistant"), null);
  const chat = { messages: [{ role: "system", content: system }, { role: "user", content: "Hello" }] };
  const run = async (path: string, body: unknown, key: "door" | "helper" = "door") => {
    const response = await relay(request("POST", body, tokenFor(key)), { params: Promise.resolve({ path: path.split("/") }) });
    expect(response.status, await response.text()).toBe(200);
    return test.sent.at(-1);
  };
  await enable(true);
  const mine = createConversation();
  await add(mine.id);
  for (const [id, path, body] of [
    ["openrouter", "v1/chat/completions", chat],
    ["anthropic", "anthropic/v1/messages", { system: [{ type: "text", text: system }], messages: [] }],
    ["openai", "v1/responses", { instructions: system, input: "Hello" }],
    ["chatgpt", "codex/responses", { instructions: system, input: "Hello" }],
  ] as const) {
    changeSettings("brain", { id, model: "test" });
    putSecret(`brain.${id}`, "test-only");
    expect(await run(path, body)).toContain("Sparrow");
    expect(await run(path, body, "helper")).not.toContain("Sparrow");
  }
  changeSettings("brain", { id: "openrouter", model: "test" });
  await enable(false);
  expect(await run("v1/chat/completions", chat)).not.toContain("Sparrow");
  await enable(true);
  await removeChat(request("DELETE"), context(mine.id));
  expect(await run("v1/chat/completions", chat)).not.toContain("Sparrow");
});
