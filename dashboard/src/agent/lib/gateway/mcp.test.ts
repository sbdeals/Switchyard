import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("./tools", () => ({}));
vi.mock("../dokploy", () => ({ withSystemSession: (work: () => unknown) => work(), loadWorkspace: async () => ({ services: [], projects: [] }) }));

import { decide, listApprovals } from "../core/approvals";
import { closeDb } from "../core/db";
import { changeSettings } from "../core/settings";
import { proxy } from "@/proxy";
import { NextRequest } from "next/server";
import { GET, POST } from "@/app/api/agent/mcp/route";
import { changeAgentKey, createAgentKey, listAgentKeys, revokeAgentKey, type AgentKind } from "./keys";
import { Refusal } from "../core/route";
import { answerMcp, type Caller } from "./mcp";
import { addTools, tool } from "./registry";
import { answerApproval } from "./run";
import { HERE } from "./tools/folder";
import { lookTools } from "./tools/look";

const world = { aborted: false, changed: 0, planning: Promise.resolve(), planningStarted: false };
const EMPTY = { type: "object", properties: {} } as const;
addTools("test", () => [
  tool({ name: "look_around", title: "Look", description: "Looks", risk: "look", input: EMPTY, doing: () => "Looking", run: async (_, { note }) => { note("nearly there"); return { ok: true, text: "All is well", summary: "Looked" }; } }),
  tool({ name: "wait_long", title: "Wait", description: "Waits", risk: "look", input: EMPTY, doing: () => "Waiting", run: (_, { signal }) => new Promise((resolve) => {
    signal.addEventListener("abort", () => { world.aborted = true; resolve({ ok: false, text: "stopped", summary: "Stopped" }); });
  }) }),
  tool({ name: "change_it", title: "Change", description: "Changes", risk: "change", input: EMPTY, doing: () => "Changing", plan: async () => ({ title: "Change", lines: [], risk: "change" }), run: async () => ({ ok: false, text: "It broke", summary: "Broke" }) }),
  tool({ name: "delete_it", title: "Delete", description: "Deletes", risk: "danger", input: EMPTY, doing: () => "Deleting", plan: async () => { world.planningStarted = true; await world.planning; return { title: "Delete it", lines: [], risk: "danger" }; }, run: async () => { world.changed++; return { ok: true, text: "DONE. It is gone.", summary: "Deleted it" }; } }),
  // Like a build that nobody can stop any more.
  tool({ name: "deaf", title: "Deaf", description: "", risk: "look", input: EMPTY, doing: () => "Building", run: () => new Promise(() => {}) }),
]);

let key = "";
const request = (body: unknown, headers: Record<string, string> = {}) => new Request("http://switchyard:3001/api/agent/mcp", {
  method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body),
});
const rpc = (method: string, params: object = {}, id: number | string = 1) => request({ jsonrpc: "2.0", id, method, params });
const events = async (response: Response) => (await response.text()).split("\n\n").flatMap((part) => part.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6))));

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-secret");
  closeDb();
  Object.assign(world, { aborted: false, changed: 0, planning: Promise.resolve(), planningStarted: false });
  key = createAgentKey({ name: "Claude Code", kind: "claude-code", access: "work", projects: "all" }).key;
});

afterEach(() => { vi.useRealTimers(); });

describe("the entrance for programs", () => {
  const enter = (headers: Record<string, string>, method = "POST") => proxy(new NextRequest("http://switchyard:3001/api/agent/mcp", { method, headers }));

  it("lets a program with a key through, also one written with Node", () => {
    expect(enter({ authorization: `Bearer ${key}`, "sec-fetch-mode": "cors" }).headers.get("x-middleware-next")).toBe("1");
  });

  it("refuses every web page, even with the right key", () => {
    for (const sign of [{ origin: "http://evil.example" }, { "sec-fetch-site": "cross-site" }, { cookie: "switchyard_session=x" }] as Record<string, string>[]) {
      expect(enter({ authorization: `Bearer ${key}`, ...sign }).status).toBe(403);
    }
  });

  it("lets the code of an app in without a key, because its address is one, but never from a web page", () => {
    const send = (path: string, headers: Record<string, string> = {}) => proxy(new NextRequest(`http://switchyard:3001${path}`, { method: "PUT", headers }));
    const address = `/api/agent/mcp/upload/${"a".repeat(43)}`;
    expect(send(address).headers.get("x-middleware-next")).toBe("1");
    expect(send(address, { origin: "http://evil.example" }).status).toBe(403);
    for (const other of ["/api/agent/mcp/upload/short", `${address}/more`, "/api/agent/mcp/upload/", "/api/agent/mcp/other"]) expect(send(other).status, other).toBe(403);
  });

  it("asks for a key", async () => {
    const refused = enter({});
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toBe("Bearer");
    expect((await refused.json()).error).toBe("A key is missing. The owner makes one in Switchyard under Settings, Other assistants.");
  });

  it("finds the key however it was pasted", async () => {
    for (const shown of [key, `Bearer ${key}${key}`, `Bearer Bearer ${key}`, `Bearer "${key}"`, `bearer ${key}`, `Bearer  ${key} `]) {
      expect(enter({ authorization: shown }).headers.get("x-middleware-next"), shown).toBe("1");
      expect((await POST(request({ jsonrpc: "2.0", id: 1, method: "ping" }, { authorization: shown }))).status, shown).toBe(200);
    }
    const headers = new Headers({ "x-api-key": key, "content-type": "application/json" });
    expect((await POST(new Request("http://switchyard:3001/api/agent/mcp", { method: "POST", headers, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' }))).status).toBe(200);
  });

  it("says what to do about a key that is not one", async () => {
    // The example from a manual, a variable nobody set, and two that were cut off.
    for (const shown of ["Bearer swy_KEY", "Bearer ${SWITCHYARD_KEY}", `Bearer ${key.slice(0, 15)}`, `Bearer ${key.slice(0, 46)}`]) {
      const refused = await POST(request({ jsonrpc: "2.0", id: 1, method: "ping" }, { authorization: shown }));
      expect(refused.status, shown).toBe(401);
      expect(refused.headers.get("www-authenticate"), shown).toBe("Bearer");
      expect((await refused.json()).error, shown).toBe("This key doesn't work. Copy the whole line once more, or make a new key in Switchyard under Settings, Other assistants.");
    }
  });

  it("explains itself where assistants without a key look for a sign-in", async () => {
    for (const path of ["/.well-known/oauth-protected-resource/api/agent/mcp", "/.well-known/oauth-authorization-server", "/register"]) {
      const answer = proxy(new NextRequest(`http://switchyard:3001${path}`, { method: path === "/register" ? "POST" : "GET" }));
      expect(answer.status).toBe(404);
      expect((await answer.json()).error).toContain("under Settings");
    }
  });

  it("doesn't open anything else", () => {
    expect(proxy(new NextRequest("http://switchyard:3001/api/agent/agents", { headers: { authorization: `Bearer ${key}` } })).status).toBe(401);
    expect(proxy(new NextRequest("http://switchyard:3001/api/agent/mcp/../agents", { headers: { authorization: `Bearer ${key}` } })).status).toBe(401);
  });
});

describe("keys", () => {
  it("keeps only a hash, and a key stops working the moment it is taken back", async () => {
    expect(JSON.stringify(listAgentKeys())).not.toContain(key);
    expect((await POST(rpc("ping"))).status).toBe(200);
    revokeAgentKey(listAgentKeys()[0].id);
    const refused = await POST(rpc("ping"));
    expect(refused.status).toBe(401);
    expect((await refused.json()).error).toBe("The owner took this key back. They can make a new one in Switchyard under Settings, Other assistants.");
  });

  it("doesn't allow two assistants with the same name", () => {
    expect(() => createAgentKey({ name: "claude code", kind: "other", access: "look", projects: "all" })).toThrow("already connected");
  });
});

describe("the conversation with another assistant", () => {
  it("introduces itself in the version it is asked for", async () => {
    const hello = await POST(rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "1" } }));
    expect(hello.headers.get("mcp-session-id")).toMatch(/^[\w-]{36}$/);
    expect(await hello.json()).toMatchObject({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "switchyard" } } });
    expect((await (await POST(rpc("initialize", { protocolVersion: "1999-01-01" }))).json()).result.protocolVersion).toBe("2025-11-25");
  });

  it("shows an assistant that may only look nothing else, and holds it to that", async () => {
    const all = await (await POST(rpc("tools/list"))).json();
    expect(all.result.tools.map(({ name }: { name: string }) => name)).toEqual(["look_around", "wait_long", "change_it", "delete_it", "deaf"]);
    expect(all.result.tools[2]).toMatchObject({ inputSchema: EMPTY, annotations: { readOnlyHint: false, destructiveHint: false } });
    key = createAgentKey({ name: "Reader", kind: "other", access: "look", projects: "all" }).key;
    expect((await (await POST(rpc("tools/list"))).json()).result.tools).toHaveLength(3);
    expect((await events(await POST(rpc("tools/call", { name: "change_it" })))).at(-1).result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("only lets you look") }] });
  });

  it("keeps what is only for Switchyard's own assistant to itself", async () => {
    const ran = vi.fn(async () => ({ ok: true, text: "DONE.", summary: "Planned" }));
    addTools("own", () => [tool({ name: "plan_task", title: "Plan", description: "", risk: "look", only: "assistant", input: EMPTY, doing: () => "Planning", run: ran })]);
    expect((await (await POST(rpc("tools/list"))).json()).result.tools.map(({ name }: { name: string }) => name)).not.toContain("plan_task");
    expect((await events(await POST(rpc("tools/call", { name: "plan_task" })))).at(-1).result.content[0].text).toBe('There is no tool called "plan_task".');
    expect(ran).not.toHaveBeenCalled();
    addTools("own", () => []);
  });

  it("only shortens the list for the basic preset and omits input lengths from both lists", async () => {
    const list = async (basic: boolean) => (await (await answerMcp(rpc("tools/list"), { actor: { kind: "assistant", name: "Friday" }, access: "work", waitMs: 1, basic })).json()).result.tools;
    addTools("more", () => [tool({
      name: "rarely_used", title: "Rare", description: "", risk: "look", advanced: true, doing: () => "", run: async () => ({ ok: true, text: "", summary: "" }),
      input: { type: "object", properties: { app: { type: "string", description: "Its name", maxLength: 80 } } },
    })]);
    const full = await list(false);
    expect(full.at(-1)).toMatchObject({ name: "rarely_used", inputSchema: { type: "object", properties: { app: { type: "string", description: "Its name" } } } });
    expect(JSON.stringify(full)).not.toContain("maxLength");
    expect((await list(true)).map(({ name }: { name: string }) => name)).toEqual(full.map(({ name }: { name: string }) => name).slice(0, -1));
    addTools("more", () => []);
  });

  it("changes nothing in basic mode when the owner only wants an answer", async () => {
    const steps: string[] = [];
    const use = async (name: string, basic: boolean, onlyAsked: boolean) => (await events(await answerMcp(rpc("tools/call", { name }), {
      actor: { kind: "assistant", name: "Friday" }, access: "work", waitMs: 1, basic, onCall: async () => ({ onlyAsked, onStep: ({ title, state }) => { steps.push(`${state}: ${title}`); } }),
    }))).at(-1).result.content[0].text;
    const ran = vi.fn(async () => ({ ok: true, text: "DONE.", summary: "Stopped it" }));
    addTools("more", () => [tool({ name: "stop_it", title: "Stop it", description: "Turns it off. Its data stays.", risk: "change", input: EMPTY, doing: () => "Stopping it", plan: async () => ({ title: "Stop it", lines: [], risk: "change" }), run: ran })]);
    expect(await use("stop_it", true, true)).toMatch(/^NOT DONE, because they only asked.* Its data stays\. Now answer/);
    expect(steps).toEqual(["done: Changed nothing: you only asked"]);
    expect(ran).not.toHaveBeenCalled();
    expect(await use("look_around", true, true)).toBe("All is well");
    expect(await use("stop_it", true, false)).toBe("DONE.");
    expect(await use("stop_it", false, true)).toBe("DONE.");
    addTools("more", () => []);
  });

  it("says what it is doing, and then the result", async () => {
    const response = await POST(rpc("tools/call", { name: "look_around", arguments: {}, _meta: { progressToken: "p" } }));
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const list = await events(response);
    expect(list.slice(0, -1).map(({ params }) => params)).toEqual([
      { progressToken: "p", progress: 1, message: "Looking" }, { progressToken: "p", progress: 2, message: "Looking: nearly there" }, { progressToken: "p", progress: 3, message: "Looked" },
    ]);
    expect(list.at(-1)).toEqual({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "All is well" }], isError: false } });
  });

  it("names its own address the way the assistant reaches it, also behind a proxy", async () => {
    addTools("more", () => [tool({ name: "say_where", title: "Where", description: "", risk: "look", input: EMPTY, doing: () => "Looking", run: async () => ({ ok: true, text: `Send it to ${HERE}/api/agent/mcp/upload/abc`, summary: "" }) })]);
    const where = async (headers: Record<string, string>) =>
      (await events(await POST(request({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "say_where" } }, headers)))).at(-1).result.content[0].text;
    expect(await where({ host: "192.168.1.20:3001" })).toBe("Send it to http://192.168.1.20:3001/api/agent/mcp/upload/abc");
    expect(await where({ host: "127.0.0.1:3001", "x-forwarded-proto": "https, http", "x-forwarded-host": "yard.example.com" })).toBe("Send it to https://yard.example.com/api/agent/mcp/upload/abc");
    addTools("more", () => []);
  });

  it("names its tools in the first line, because Codex shows its AI nothing else", async () => {
    const { instructions } = (await (await POST(rpc("initialize", {}))).json()).result;
    expect(instructions.split("\n")[0]).toBe("Switchyard runs the owner's apps, websites and databases. Tools: look_around, wait_long, change_it, delete_it, deaf.");
  });

  it("keeps showing signs of life while it waits", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const response = await POST(rpc("tools/call", { name: "wait_long", _meta: { progressToken: 5 } }));
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    expect((await reader.read()).value).toBe(": the answer is coming\n\n");
    expect((await reader.read()).value).toContain('"progress":1,"message":"Waiting"');
    vi.advanceTimersByTime(15_000);
    expect((await reader.read()).value).toBe(": still working\n\n");
    expect((await reader.read()).value).toContain('"progress":2,"message":"Waiting"');
    await reader.cancel();
  });

  it("tells the person at the other end that their OK is missing", async () => {
    changeSettings("assistant", { care: "everything" });
    const reader = (await POST(rpc("tools/call", { name: "change_it", _meta: { progressToken: 5 } }))).body!.pipeThrough(new TextDecoderStream()).getReader();
    let seen = "";
    while (!seen.includes("Waiting")) seen += (await reader.read()).value;
    expect(seen).toContain('"message":"Waiting for your OK in Switchyard: Change"');
    await reader.cancel();
  });

  it("waits long for the owner only where the answer comes by itself, and else says soon what is missing", async () => {
    changeSettings("assistant", { care: "everything" });
    vi.useFakeTimers();
    const answerOf = async (program: string, kind: AgentKind = "claude-code") => {
      const done = { text: "" };
      const { key: own } = createAgentKey({ name: `${kind} ${program}`, kind, access: "work", projects: "all" });
      void events(await POST(request({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "change_it" } }, { "user-agent": program, authorization: `Bearer ${own}` })))
        .then((list) => { done.text = list.at(-1).result.content[0].text; });
      await vi.advanceTimersByTimeAsync(46_000);
      return done;
    };
    for (const [program, kind] of [["codex-mcp-client/0.180.0", "codex"], ["claude-code/2.1.358 (sdk-cli)"], ["node", "cursor"], ["node", "other"], ["Cursor/3.0", "gemini-cli"]] as const) {
      expect((await answerOf(program, kind)).text, program).toContain("NOT DONE YET");
    }
    const patient = [await answerOf("claude-code/2.1.358 (cli)"), await answerOf("node", "gemini-cli")];
    expect(patient.map(({ text }) => text)).toEqual(["", ""]);
    await vi.advanceTimersByTimeAsync(28 * 60_000);
    for (const { text } of patient) expect(text).toContain("NOT DONE YET");
  });

  it("lets Codex say what is missing, and then wait for the answer", async () => {
    addTools("later", (kind) => lookTools(kind).filter(({ name }) => name === "check_request"));
    vi.useFakeTimers();
    ({ key } = createAgentKey({ name: "Codex", kind: "codex", access: "work", projects: "all" }));
    const call = async (name: string, args: object = {}, program = "codex-mcp-client/0.180.0") => {
      const said = { text: "" };
      void events(await POST(request({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { "user-agent": program })))
        .then((list) => { said.text = list.at(-1).result.content[0].text; });
      await vi.advanceTimersByTimeAsync(46_000);
      return said;
    };
    const first = await call("delete_it");
    const [{ id }] = listApprovals("waiting");
    expect(first.text).toBe(`NOT DONE YET. This waits for the owner's OK in Switchyard: Delete it. Tell them so in one sentence, then call check_request with id ${id}: it waits until this is over. Don't call delete_it again for this.`);
    const later = `NOT DONE YET. This waits for the owner's OK in Switchyard: Delete it. Tell them so in one sentence and stop here. Later, check_request with id ${id} says how it ended. Don't call delete_it again for this.`;
    expect((await call("check_request", { id }, "node")).text).toBe(later);
    const tired = await call("check_request", { id });
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(tired.text).toBe("");
    await vi.advanceTimersByTimeAsync(8 * 60_000);
    expect(tired.text).toBe(later);
    const patient = await call("check_request", { id });
    expect(patient.text).toBe("");
    answerApproval(id, "approved", "Sam");
    await vi.advanceTimersByTimeAsync(100);
    expect(patient.text).toBe("DONE. It is gone.");
    addTools("later", () => []);
  });

  it("marks what didn't work", async () => {
    expect((await events(await POST(rpc("tools/call", { name: "change_it" })))).at(-1).result).toEqual({ content: [{ type: "text", text: "It broke" }], isError: true });
  });

  it("stops when it is told to, and only the right one of two programs with the same key", async () => {
    const running = POST(new Request(rpc("tools/call", { name: "wait_long" }, 7), { headers: { ...Object.fromEntries(rpc("x").headers), "mcp-session-id": "one" } }));
    const cancel = (session: string) => POST(request({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } }, { "mcp-session-id": session }));
    const response = await running;
    expect((await cancel("two")).status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(world.aborted).toBe(false);
    await cancel("one");
    expect((await events(response)).at(-1).result.isError).toBe(true);
    expect(world.aborted).toBe(true);
  });

  it("stops when the program goes away", async () => {
    const response = await POST(rpc("tools/call", { name: "wait_long" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await response.body!.cancel();
    expect(world.aborted).toBe(true);
  });

  it("stops with the conversation that it is for, and begins nothing for one that is over", async () => {
    const owner = new AbortController();
    const caller: Caller = { actor: { kind: "assistant", name: "Friday" }, access: "work", waitMs: 1_000, onCall: async () => ({ conversationId: "talk", signal: owner.signal }) };
    const running = await answerMcp(rpc("tools/call", { name: "wait_long" }), caller);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(world.aborted).toBe(false);
    owner.abort();
    expect((await events(running)).at(-1).result.content[0].text).toBe("stopped");
    const said = (await events(await answerMcp(rpc("tools/call", { name: "delete_it" }), caller))).at(-1);
    expect(said.result.content[0].text).toBe("This was stopped before anything was done.");
    expect(listApprovals()).toEqual([]);
  });

  it("tells Switchyard's own assistant in so many words when nothing was done", async () => {
    addTools("own", () => [tool({
      name: "put_online", title: "Put it online", description: "", risk: "change", input: EMPTY, doing: () => "Putting it online",
      plan: async () => { throw new Refusal("There is no project called “Garden”."); }, run: async () => ({ ok: true, text: "DONE.", summary: "" }),
    })]);
    const said = async (answer: Promise<Response>) => (await events(await answer)).at(-1).result;
    expect(await said(answerMcp(rpc("tools/call", { name: "put_online" }), { actor: { kind: "assistant", name: "Friday" }, access: "work", waitMs: 1 }))).toEqual({ content: [{ type: "text", text: "NOT DONE. Nothing was changed. There is no project called “Garden”." }], isError: false });
    // For the others the protocol has a word of its own.
    expect(await said(POST(rpc("tools/call", { name: "put_online" })))).toEqual({ content: [{ type: "text", text: "There is no project called “Garden”." }], isError: true });
    addTools("own", () => []);
  });

  it("changes nothing for a program that left before it could begin", async () => {
    const said = (await events(await POST(new Request(rpc("tools/call", { name: "change_it" }), { signal: AbortSignal.abort() })))).at(-1);
    expect(said.result.content[0].text).toBe("This was stopped before anything was done.");
  });

  describe("whose list of tools has changed", () => {
    const CHANGED = { jsonrpc: "2.0", method: "notifications/tools/list_changed" };
    const line = () => {
      const it = { read: null as string | null, tell: new Set<() => void>() };
      const caller: Caller = {
        actor: { kind: "assistant", name: "Friday" }, access: "work", waitMs: 1,
        line: { isOld: (list) => it.read !== list, wasRead(list) { it.read = list; }, listen(tell) { it.tell.add(tell); return () => { it.tell.delete(tell); }; } },
      };
      return { it, ask: (method: string, params?: object) => answerMcp(rpc(method, params), caller), open: (signal?: AbortSignal) => answerMcp(new Request("http://switchyard:3001/api/agent/door/mcp", { signal }), caller) };
    };
    const changeTools = () => addTools("more", () => [tool({ name: "new_one", title: "New", description: "", risk: "look", input: EMPTY, doing: () => "", run: async () => ({ ok: true, text: "", summary: "" }) })]);
    afterEach(() => { addTools("more", () => []); });

    it("hears it at once on the line that it keeps open", async () => {
      const { it, ask, open } = line();
      const gone = new AbortController();
      const reader = (await open(gone.signal)).body!.pipeThrough(new TextDecoderStream()).getReader();
      expect((await reader.read()).value).toBe("retry: 5000\n\n");
      // It hasn't read any list since Switchyard started.
      expect((await reader.read()).value).toBe(`event: message\ndata: ${JSON.stringify(CHANGED)}\n\n`);
      await ask("tools/list");
      for (const tell of it.tell) tell();
      expect((await reader.read()).value).toContain("list_changed");
      gone.abort();
      expect((await reader.read()).done).toBe(true);
      expect(it.tell.size).toBe(0);
    });

    it("leaves no line behind when it goes away before that is open", async () => {
      const { it, open } = line();
      const reader = (await open(AbortSignal.abort())).body!.getReader();
      for (let piece = await reader.read(); !piece.done; piece = await reader.read());
      expect(it.tell.size).toBe(0);
    });

    it("isn't disturbed when it has the right one", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const { ask, open } = line();
      await ask("tools/list");
      const reader = (await open()).body!.pipeThrough(new TextDecoderStream()).getReader();
      await reader.read();
      const next = reader.read();
      await new Promise((resolve) => setTimeout(resolve, 20));
      vi.advanceTimersByTime(15_000);
      expect((await next).value).toBe(": still here\n\n");
      await reader.cancel();
    });

    it("hears it in front of the next answer if that line is gone, and only until it has read it", async () => {
      const { ask } = line();
      await ask("tools/list");
      expect(await (await ask("ping")).json()).toMatchObject({ result: {} });
      changeTools();
      expect(await events(await ask("ping"))).toEqual([CHANGED, { jsonrpc: "2.0", id: 1, result: {} }]);
      expect((await events(await ask("tools/call", { name: "look_around" })))[0]).toEqual(CHANGED);
      await ask("tools/list");
      expect((await events(await ask("tools/call", { name: "look_around" }))).map(({ method }) => method)).not.toContain(CHANGED.method);
    });

    it("is told in the greeting that this can happen", async () => {
      expect((await (await line().ask("initialize")).json()).result.capabilities).toEqual({ tools: { listChanged: true } });
    });
  });

  it("answers what it doesn't understand as the rules say", async () => {
    expect((await POST(request("{nonsense"))).status).toBe(400);
    expect((await (await POST(rpc("resources/list"))).json()).error.code).toBe(-32601);
    expect((await POST(request({ jsonrpc: "2.0", method: "notifications/initialized" }))).status).toBe(202);
    expect((await GET(new Request("http://switchyard:3001/api/agent/mcp", { headers: { authorization: `Bearer ${key}` } }))).status).toBe(405);
    expect((await POST(request("x".repeat(2_000_001)))).status).toBe(413);
  });
});

describe("several at once, and one that goes away", () => {
  it("stops one that repeats itself, and nobody else with the same key", async () => {
    const look = async (session: string) => (await events(await POST(request({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "look_around" } }, { "mcp-session-id": session })))).at(-1).result.isError;
    for (const session of ["a", "b", "c", "d", "e", "f"]) expect(await look(session), session).toBe(false);
    for (let i = 0; i < 11; i++) expect(await look("a")).toBe(false);
    expect(await look("a")).toBe(true);
    expect(await look("b")).toBe(false);
  });

  const ask = (of: string, session = "", id = 1) => POST(request({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "delete_it" } }, { authorization: `Bearer ${of}`, "mcp-session-id": session }));
  const textOf = async (response: Response) => (await events(response)).at(-1).result.content[0].text;
  const questions = (count: number) => vi.waitFor(() => { expect(listApprovals("waiting")).toHaveLength(count); return listApprovals("waiting"); });

  it.each([{ access: "look" as const }, { projects: ["one"] }])("withdraws only this key's pending requests after a permission change %j", async (rights) => {
    const [{ id }] = listAgentKeys();
    const other = createAgentKey({ name: "Another client", kind: "other", access: "work", projects: "all" });
    const [mine, theirs] = await Promise.all([ask(key), ask(other.key)]);
    await questions(2);
    changeAgentKey(id, rights);
    expect(await textOf(mine)).toContain("NOT DONE. The owner changed this assistant's permissions.");
    expect(listApprovals("waiting").map((question) => question.actor.keyId)).toEqual([other.agent.id]);
    expect(listApprovals().find((question) => question.actor.keyId === id)?.status).toBe("expired");
    expect(world.changed).toBe(0);
    revokeAgentKey(other.agent.id);
    await textOf(theirs);
  });

  it("keeps a pending request when only the name and project order change", async () => {
    const [{ id }] = listAgentKeys();
    changeAgentKey(id, { projects: ["one", "two"] });
    const response = await ask(key);
    const [original] = await questions(1);
    changeAgentKey(id, { name: "Laptop", access: "work", projects: ["two", "one"] });
    expect(listApprovals("waiting")).toEqual([original]);
    revokeAgentKey(id);
    await textOf(response);
  });

  it("rechecks permissions after planning, before opening a request", async () => {
    const [{ id }] = listAgentKeys();
    let finish = () => {};
    world.planning = new Promise((resolve) => { finish = resolve; });
    const response = await ask(key);
    await vi.waitFor(() => expect(world.planningStarted).toBe(true));
    changeAgentKey(id, { access: "look" });
    finish();
    expect(await textOf(response)).toContain("only lets you look");
    expect(listApprovals()).toEqual([]);
    expect(world.changed).toBe(0);
  });

  it("asks once for each assistant, says who asks, and an OK counts for that one only", async () => {
    const codex = createAgentKey({ name: "Codex on the desktop", kind: "codex", access: "work", projects: "all" }).key;
    const [first, second] = await Promise.all([ask(key), ask(codex)]);
    const [ofCodex, ofClaude] = (await questions(2)).sort((a, b) => b.actor.name.localeCompare(a.actor.name));
    expect([ofCodex.actor.name, ofClaude.actor.name]).toEqual(["Codex on the desktop", "Claude Code"]);
    answerApproval(ofCodex.id, "approved", "Alex");
    expect(await textOf(second)).toBe("DONE. It is gone.");
    expect(world.changed).toBe(1);
    answerApproval(ofClaude.id, "refused", "Alex");
    expect(await textOf(first)).toContain("The owner said no.");
    expect(world.changed).toBe(1);
  });

  it("does it once when two programs with the same key ask for the same", async () => {
    const both = await Promise.all([ask(key, "one"), ask(key, "two")]);
    const [question] = await questions(1);
    answerApproval(question.id, "approved", "Alex");
    expect(await Promise.all(both.map(textOf))).toEqual(["DONE. It is gone.", "DONE. It is gone."]);
    expect(world.changed).toBe(1);
  });

  it("keeps the question of a program that went away, does it once, and never asks twice for the same", async () => {
    const response = await ask(key);
    const [question] = await questions(1);
    await response.body!.cancel();
    // It is back, and asks again.
    const again = await ask(key);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await questions(1))[0].id).toBe(question.id);
    answerApproval(question.id, "approved", "Alex");
    expect(await textOf(again)).toBe("DONE. It is gone.");
    expect(world.changed).toBe(1);
  });

  it("ends everything at once when the key is taken back in the middle, and nothing can be approved any more", async () => {
    const id = listAgentKeys()[0].id;
    const other = createAgentKey({ name: "Codex", kind: "codex", access: "work", projects: "all" }).key;
    const [asking, working, ofAnother] = [await ask(key), await POST(rpc("tools/call", { name: "deaf" }, 2)), await ask(other)];
    const mine = (await questions(2)).find(({ actor }) => actor.keyId === id)!;
    revokeAgentKey(id);
    for (const response of [asking, working]) {
      expect((await events(response)).at(-1).result).toEqual({ isError: true, content: [{ type: "text", text: "The owner took your key back, so nothing more happens here. Tell them that, and stop." }] });
    }
    expect(decide(mine.id, "approved", "Alex")).toBe(false);
    expect(world.changed).toBe(0);
    // The other one doesn't notice.
    answerApproval((await questions(1))[0].id, "approved", "Alex");
    expect(await textOf(ofAnother)).toBe("DONE. It is gone.");
  });

  it("doesn't ask any more for one that was sent away, or that left, while it was still looking", async () => {
    for (const leave of [(response: Response) => response.body!.cancel(), () => { revokeAgentKey(listAgentKeys()[0].id); }]) {
      let planned = () => {};
      world.planning = new Promise((resolve) => { planned = resolve; });
      const response = await ask(key);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await leave(response);
      planned();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(listApprovals()).toEqual([]);
    }
  });
});
