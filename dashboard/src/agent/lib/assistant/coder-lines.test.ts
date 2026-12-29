import { describe, expect, it } from "vitest";
import { hear, listen } from "./coder-lines";

// Lines that Claude Code 2.1.358 and Codex 0.180.0 really wrote, shortened.
const session = "92213e8a-04bd-4b74-b93a-54f1ad1d3fae";
const claude = (content: object[], more = {}) => JSON.stringify({ type: "assistant", message: { role: "assistant", content }, parent_tool_use_id: null, session_id: session, ...more });
const uses = (name: string, input: object) => claude([{ type: "tool_use", id: "toolu_1", name, input }]);
const codex = (type: string, item: object) => JSON.stringify({ type, item: { id: "item_1", ...item } });

describe("what Claude Code says while it works", () => {
  it("tells which conversation it is, so that it can go on later", () => {
    expect(hear("claude", JSON.stringify({ type: "system", subtype: "init", cwd: "/workspace/demo", session_id: session, tools: ["Bash"] }))).toEqual({ session });
  });

  it("becomes one line for the owner", () => {
    expect(hear("claude", uses("Write", { file_path: "/workspace/demo/index.html", content: "<h1>Hi</h1>" }))).toEqual({ doing: "Writing index.html" });
    expect(hear("claude", uses("Edit", { file_path: "/workspace/demo/src/app.ts", old_string: "a", new_string: "b" }))).toEqual({ doing: "Writing app.ts" });
    expect(hear("claude", uses("Bash", { command: "sleep 2; ls -la", description: "List the files" }))).toEqual({ doing: "List the files" });
    expect(hear("claude", uses("Bash", { command: "npm test -- --run" }))).toEqual({ doing: "Running npm test -- --run" });
    expect(hear("claude", uses("SomethingNew", {}))).toEqual({});
  });

  it("ends with its report", () => {
    expect(hear("claude", claude([{ type: "text", text: "I'll start with the page." }]))).toEqual({ said: "I'll start with the page." });
    expect(hear("claude", JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 4, result: "The page says hello.", session_id: session }))).toEqual({ said: "The page says hello." });
  });

  it("keeps what a helper of its own says out of the report", () => {
    expect(hear("claude", claude([{ type: "text", text: "Found three files." }], { parent_tool_use_id: "toolu_9" }))).toEqual({});
  });

  it("says why it stopped", () => {
    expect(hear("claude", JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "Not logged in · Please run /login" }))).toEqual({ problem: "Not logged in · Please run /login" });
    expect(hear("claude", JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["No conversation found with session ID: x"] }))).toEqual({ problem: "No conversation found with session ID: x" });
    expect(hear("claude", JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true }))).toEqual({ problem: "It stopped without saying why." });
  });
});

describe("what Codex says while it works", () => {
  it("tells which conversation it is", () => {
    expect(hear("codex", '{"type":"thread.started","thread_id":"01a2b1bf-f590-7e21-a769-8f97a349ed3e"}')).toEqual({ session: "01a2b1bf-f590-7e21-a769-8f97a349ed3e" });
  });

  it("becomes one line for the owner", () => {
    const command = { type: "command_execution", command: "/bin/sh -lc 'sleep 2; echo hello > hello.txt; ls -la'", aggregated_output: "", exit_code: null, status: "in_progress" };
    expect(hear("codex", codex("item.started", command))).toEqual({ doing: "Running sleep 2; echo hello > hello.txt; ls -la" });
    expect(hear("codex", codex("item.completed", { ...command, exit_code: 0, status: "completed" }))).toEqual({});
    expect(hear("codex", codex("item.completed", { type: "file_change", changes: [{ path: "/workspace/demo/hello.txt", kind: "add" }], status: "completed" }))).toEqual({ doing: "Writing hello.txt", patchFailed: false });
    expect(hear("codex", codex("item.completed", { type: "agent_message", text: "Done: hello.txt says hello." }))).toEqual({ said: "Done: hello.txt says hello." });
  });

  it("remembers a failed Windows patch until a successful retry, keeping its private path out of progress", () => {
    const listener = listen("codex", () => {});
    const change = (status: string) => codex("item.completed", { type: "file_change", status, changes: [{ path: "C:\\Users\\owner\\inventory\\index.html", kind: "add" }] });
    listener.line(change("failed"));
    listener.line(codex("item.completed", { type: "agent_message", text: "No files were created." }));
    listener.line('{"type":"turn.completed"}');
    expect(listener.heard).toMatchObject({ patchFailed: true, doing: "Couldn't write index.html" });
    listener.line(change("completed"));
    expect(listener.heard).toMatchObject({ patchFailed: false, doing: "Writing index.html" });
  });

  it("leaves out how Codex wraps a command, and where the box keeps its folders", () => {
    const doing = (command: string) => hear("codex", JSON.stringify({ type: "item.started", item: { type: "command_execution", command } })).doing;
    expect(doing(`/bin/sh -lc "cd /workspace/ferry && echo '<h1>\\"Times\\"</h1>' > index.html"`)).toBe(`Running cd ferry && echo '<h1>"Times"</h1>' > index.html`);
    expect(doing("bash -lc ls")).toBe("Running ls");
    expect(doing("npm test")).toBe("Running npm test");
  });

  it("doesn't take a warning for a problem", () => {
    expect(hear("codex", codex("item.completed", { type: "error", message: "Model metadata for `pretend` not found.", severity: "warning" }))).toEqual({});
    expect(hear("codex", '{"type":"error","message":"Reconnecting... 1/5"}')).toEqual({ doing: "Trying to connect again" });
    expect(hear("codex", '{"type":"turn.failed","error":{"message":"You have hit your usage limit."}}')).toEqual({ problem: "You have hit your usage limit." });
  });
});

describe("everything together", () => {
  it("survives lines that are none, and keeps the owner's line short", () => {
    for (const line of ["", "Reading additional input from stdin.", "{", "null", "[]", '"text"', '{"type":"assistant"}', '{"type":"assistant","message":{"content":"text"}}', '{"type":"item.started"}']) {
      expect(hear("claude", line), line).toEqual({});
      expect(hear("codex", line), line).toEqual({});
    }
    const { doing } = hear("claude", uses("Bash", { command: `echo ${"x".repeat(500)}\nsecond line` }));
    expect(doing!.length).toBeLessThanOrEqual(80);
    expect(doing).not.toContain("\n");
  });

  it("adds up to how it went", () => {
    const doing: string[] = [];
    const listener = listen("claude", (text) => doing.push(text));
    for (const line of [
      JSON.stringify({ type: "system", subtype: "init", session_id: session }),
      claude([{ type: "text", text: "First the page." }, { type: "tool_use", id: "t", name: "Write", input: { file_path: "/a/index.html" } }]),
      JSON.stringify({ type: "result", is_error: false, result: "The page says hello." }),
    ]) listener.line(line);
    expect(listener.heard).toEqual({ session, doing: "Writing index.html", said: "The page says hello." });
    expect(doing).toEqual(["Writing index.html"]);
  });
});
