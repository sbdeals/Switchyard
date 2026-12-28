import { describe, expect, it, vi } from "vitest";
import { coderServer, serverWords } from "./coder-server";
import type { CoderWorker } from "./coder-worker";

const result = (code = 0, out = "") => ({ code, out, bytes: Buffer.from(out), err: "" });
function fixture(session: string | null = null, model?: string, internet = false) {
  const run = vi.fn<CoderWorker["run"]>().mockResolvedValue(result(0, "real output"));
  const controller = new AbortController();
  const remember = vi.fn();
  const server = coderServer({
    worker: { folder: "/workspace/demo", run, internet }, signal: controller.signal, session, text: "Build an inventory.", model, remember, progress: vi.fn(),
  });
  const messages: unknown[] = [];
  server.onInput((line) => messages.push(line === null ? null : JSON.parse(line)));
  const reply = (message: unknown) => server.onLine(JSON.stringify(message));
  const start = () => {
    reply({ id: 1, result: {} });
    reply({ id: 2, result: { config: {} } });
    reply({ id: 3, result: { thread: { id: "thread" }, model, modelProvider: model ? "switchyard" : "openai", sandbox: { type: "readOnly" } } });
    reply({ id: 4, result: { turn: { id: "turn" } } });
  };
  const event = (method: string, params: object, id?: number) => reply({ method, params: { threadId: "thread", ...params }, id });
  const complete = () => {
    event("item/completed", { item: { type: "agentMessage", text: "Report" } });
    event("turn/completed", { turn: { status: "completed" } });
    return server.finish(result());
  };
  return { start, run, controller, remember, messages, reply, event, complete, server };
}

describe("the isolated Codex worker", () => {
  it.each([true, false])("keeps the tool and job instructions consistent with the worker's internet grant (%s)", (internet) => {
    const r = fixture(null, undefined, internet);
    r.start();
    const description = internet ? "Use the HTTP or HTTPS proxy" : "No internet access.";
    expect(JSON.stringify(r.messages.at(-2))).toContain(description);
    expect(JSON.stringify(r.messages.at(-1))).toContain(description);
  });

  it("uses only the chosen model, keeps execution off the account server and waits for actual worker output", async () => {
    const r = fixture(null, "--literal-model");
    r.start();
    expect(r.remember).toHaveBeenCalledWith("thread");
    expect(r.messages.at(-2)).toMatchObject({
      method: "thread/start", params: { sandbox: "read-only", environments: [], model: "--literal-model", modelProvider: "switchyard", allowProviderModelFallback: false },
    });
    expect(r.messages.at(-1)).toMatchObject({ method: "turn/start", params: { environments: [] } });
    r.event("item/tool/call", { tool: "run_command", arguments: { cmd: "node --test" } }, 8);
    r.event("item/tool/call", { tool: "edit_files", arguments: { patch: "file patch" } }, 9);
    await vi.waitFor(() => expect(r.messages).toHaveLength(7));
    expect(r.run.mock.calls).toEqual([
      [{ command: ["/bin/sh", "-c", "node --test"] }],
      [{ command: ["/usr/local/bin/apply_patch"], input: Buffer.from("file patch") }],
    ]);
    expect(r.messages.at(-1)).toEqual({ id: 9, result: { success: true, contentItems: [{ type: "inputText", text: "Exit code: 0\nreal output" }] } });
    expect((await r.complete()).heard).toMatchObject({ said: "Report", session: "thread", patchFailed: false });
    expect(r.messages.at(-1)).toBeNull();
  });

  it.each(["item/fileChange/requestApproval", "item/commandExecution/requestApproval", "item/tool/call"])("does not approve or run %s in the signed-in box", async (method) => {
    const r = fixture();
    r.start();
    r.event(method, { tool: "arbitrary", arguments: { cmd: "cmd" } }, 123);
    expect(r.run).not.toHaveBeenCalled();
    expect(r.messages.at(-1)).toBeNull();
    expect(r.messages).not.toContainEqual(expect.objectContaining({ id: 123 }));
    expect((await r.server.finish(result())).heard.problem).toContain("outside");
  });

  it("does not execute a request from a different thread", () => {
    const r = fixture();
    r.start();
    r.event("item/tool/call", { tool: "run_command", threadId: "different", arguments: { cmd: "command" } }, 7);
    expect(r.messages.at(-1)).toBeNull();
    expect(r.run).not.toHaveBeenCalled();
  });

  it("keeps a resumed thread away from the signed-in filesystem and reports worker failure", async () => {
    const r = fixture("thread");
    r.start();
    expect(r.messages.at(-2)).toMatchObject({ method: "thread/resume", params: { threadId: "thread", sandbox: "read-only" } });
    expect(r.messages.at(-1)).toMatchObject({ method: "turn/start", params: { environments: [] } });
    r.run.mockResolvedValueOnce(result(1));
    r.event("item/tool/call", { tool: "edit_files", arguments: { patch: "a" } }, 10);
    await vi.waitFor(() => expect(r.messages.at(-1)).toMatchObject({ id: 10, result: { success: false } }));
    expect((await r.complete()).heard).toMatchObject({ patchFailed: true, problem: expect.stringContaining("failed") });
  });

  it("never submits the job when other tools are connected or the sandbox differs", () => {
    const r = fixture();
    r.reply({ id: 2, result: { config: { mcp_servers: { other: {} } } } });
    expect(r.messages.at(-1)).toBeNull();
    const other = fixture();
    other.reply({ id: 3, result: { thread: { id: "thread" }, sandbox: { type: "workspaceWrite" } } });
    expect(other.messages.at(-1)).toBeNull();
    expect(other.remember).not.toHaveBeenCalled();
  });

  it("stops queued work and treats an unexpected disconnect as failure", async () => {
    const r = fixture();
    r.start();
    r.event("item/tool/call", { tool: "run_command", arguments: { cmd: "queued" } }, 11);
    r.controller.abort();
    expect((await r.server.finish(result())).heard.problem).toContain("ended without a result");
    expect(r.run).not.toHaveBeenCalled();
  });

  it("constructs a custom door configuration only when a configured model is lent", () => {
    expect(serverWords().join(" ")).not.toContain("SWITCHYARD_KEY");
    const words = serverWords("http://switchyard-door:8080/v1");
    expect(words.slice(0, 4)).toEqual(["codex", "app-server", "--listen", "stdio://"]);
    expect(words.join(" ")).toContain('env_key="SWITCHYARD_KEY"');
    expect(words.join(" ")).not.toMatch(/danger|bypass|auto-review/);
  });
});
