import "server-only";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { AgentDriverId } from "./types";

type CliId = Extract<AgentDriverId, "codex-cli" | "claude-code" | "gemini-cli">;

// Only trusted, operator-installed launchers. No lookup on the dashboard's
// PATH, provider credentials, project settings or admin MCP configuration.
const commands = {
  "codex-cli": ["codex", "exec", "--json", "--sandbox", "read-only", "--ephemeral",
    "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules",
    "--disable", "shell_tool", "--disable", "apps", "--disable", "plugins",
    "--disable", "hooks", "--disable", "multi_agent", "--disable", "view_image",
    "--disable", "computer_use", "--disable", "browser_use", "--disable", "image_generation",
    "--disable", "code_mode",
    "-c", 'web_search="disabled"', "-c", 'forced_login_method="chatgpt"', "-"],
  "claude-code": ["claude", "-p", "--output-format", "json", "--tools", "",
    "--safe-mode", "--permission-mode", "dontAsk", "--strict-mcp-config", "--no-session-persistence"],
  "gemini-cli": ["gemini", "--output-format", "json", "--approval-mode", "plan",
    "--admin-policy", "deny-all.toml", "--extensions", "none", "--allowed-mcp-server-names", "none"],
} as const;

/** Parse only final assistant output. No diagnostic, partial or tool frames. */
function finalMessage(id: CliId, stdout: string): string {
  const invalid = new Error("Incomplete CLI response.");
  if (id === "codex-cli") {
    let message = "";
    let complete = false;
    for (const line of stdout.trim().split(/\r?\n/)) {
      const frame: { type?: string; item?: { type?: string; text?: string } } = JSON.parse(line);
      if (complete) throw invalid;
      if (frame.type === "turn.completed") complete = true;
      else if (frame.type === "item.completed" && frame.item?.type === "agent_message"
        && typeof frame.item.text === "string") message = frame.item.text;
      else if (frame.type !== "thread.started" && frame.type !== "turn.started"
        && !((frame.type === "item.started" || frame.type === "item.completed")
          && (frame.item?.type === "reasoning" || frame.item?.type === "agent_message"))) throw invalid;
    }
    if (complete && message) return message;
  } else {
    const result: Record<string, unknown> = JSON.parse(stdout);
    if (result.error || result.function_call || (result.tool_calls != null &&
      (!Array.isArray(result.tool_calls) || result.tool_calls.length))) throw invalid;
    if (id === "claude-code" && result.type === "result" && result.subtype === "success"
      && result.is_error === false && typeof result.result === "string") return result.result;
    if (id === "gemini-cli" && typeof result.response === "string") return result.response;
  }
  throw invalid;
}

/** Probes use --version only. A real turn gets its prompt solely over stdin. */
export async function invokeCli(id: CliId, actorId?: string, prompt?: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const dir = process.env.SWITCHYARD_AGENT_CLI_DIR;
  if (!actorId || actorId !== process.env.SWITCHYARD_AGENT_CLI_USER_ID || !dir || !isAbsolute(dir)) {
    throw new Error("CLI unavailable.");
  }
  const probe = prompt === undefined;
  const [name, ...args] = commands[id];
  const cwd = await mkdtemp(join(tmpdir(), "switchyard-turn-"));
  try {
    signal?.throwIfAborted();
    if (!probe && id === "gemini-cli") {
      await writeFile(join(cwd, "deny-all.toml"), '[[rule]]\ntoolName = "*"\ndecision = "deny"\npriority = 999\n');
      signal?.throwIfAborted();
    }
    const output = await new Promise<string>((resolve, reject) => {
      const group = process.platform !== "win32";
      // Operators supply the executable at runtime. Keep the host directory
      // and launcher out of the standalone bundle's file trace.
      const launcher = join(/* turbopackIgnore: true */ dir, name);
      const cli = spawn(/* turbopackIgnore: true */ launcher, probe ? ["--version"] : args, {
        cwd, shell: false, detached: group, stdio: ["pipe", "pipe", "ignore"],
        env: { HOME: cwd, PATH: "/usr/local/bin:/usr/bin:/bin", NODE_ENV: "production" },
      });
      const chunks: Buffer[] = [];
      let bytes = 0;
      let finished = false;
      const finish = () => {
        if (finished) return false;
        finished = true;
        clearTimeout(timeout);
        signal?.removeEventListener("abort", cancel);
        return true;
      };
      const cancel = () => {
        if (!finish()) return;
        cli.stdin.destroy();
        cli.stdout.destroy();
        try {
          if (group && cli.pid) process.kill(-cli.pid, "SIGKILL");
          else cli.kill("SIGKILL");
        } catch { /* Already exited. */ }
        reject(signal?.aborted ? new DOMException("Turn cancelled.", "AbortError") : new Error("CLI unavailable."));
      };
      const timeout = setTimeout(cancel, probe ? 2000 : 45_000);
      cli.on("error", cancel);
      cli.stdin.on("error", cancel);
      cli.stdout.on("error", cancel);
      cli.stdout.on("data", (chunk: Buffer) => {
        if (finished) return;
        bytes += chunk.length;
        if (bytes > (probe ? 4096 : 128 * 1024)) cancel();
        else chunks.push(chunk);
      });
      cli.on("close", (code) => {
        if (!finish()) return;
        if (code === 0) resolve(Buffer.concat(chunks).toString("utf8").trim());
        else reject(new Error("CLI unavailable."));
      });
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      else cli.stdin.end(prompt);
    });
    return probe ? output : finalMessage(id, output);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
