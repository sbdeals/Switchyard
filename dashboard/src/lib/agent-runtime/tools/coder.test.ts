import { EventEmitter } from "node:events";
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  symlinkSync, truncateSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { coderStamp, coderTools, resolveCoder } from "./coder";
import type { ToolContext } from "./contract";

vi.mock("server-only", () => ({}));
const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn }));

const { give_to_coder: give } = coderTools;
const request = { folder: "Projects/shop", job: "Fix $(example)\nsecret-canary" };
const claude = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Done secret-canary" });
const codex = [
  { type: "thread.started" },
  { type: "item.completed", item: { type: "command_execution", aggregated_output: "private diagnostic" } },
  { type: "item.completed", item: { type: "agent_message", text: "Done secret-canary" } },
  { type: "turn.completed" },
].map(frame => JSON.stringify(frame)).join("\n");
let root: string, source: string, launchers: string, ctx: ToolContext;
let controller: AbortController;
const configure = (write = true) => vi.stubEnv("AGENT_OWNER_FOLDERS", JSON.stringify([{
  name: "Projects", path: join(root, "projects"), projectId: "p", organizationId: "o", write,
}]));

beforeEach(() => {
  spawn.mockReset();
  root = mkdtempSync(join(realpathSync(tmpdir()), "switchyard-coder-test-"));
  launchers = join(root, "bin");
  source = join(root, "projects", "shop");
  mkdirSync(launchers);
  mkdirSync(source, { recursive: true });
  for (const name of ["codex", "claude"]) writeFileSync(join(launchers, name), "", { mode: 0o700 });
  writeFileSync(join(source, "main.ts"), "before");
  writeFileSync(join(source, ".env"), "hidden");
  writeFileSync(join(source, "AGENTS.md"), "private");
  vi.stubEnv("SWITCHYARD_AGENT_CODER_DIR", launchers);
  vi.stubEnv("SWITCHYARD_AGENT_CLI_USER_ID", "account");
  vi.stubEnv("SWITCHYARD_AGENT_CLI_DIR", "");
  vi.stubEnv("DOKPLOY_API_KEY", "secret-canary");
  controller = new AbortController();
  ctx = {
    projectId: "p", organizationId: "o", actorId: "account", role: "owner", driverId: "local-ollama",
    snapshot: { scope: { projectId: "p" } }, signal: controller.signal, sessionId: "session", callId: "call",
    redact: (text: string) => text.replaceAll("secret-canary", "[REDACTED]"),
  } as ToolContext;
  configure();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function fake(output: string | undefined, edit?: (cwd: string) => void, exit = 0) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn(), prompt: "",
  });
  spawn.mockImplementationOnce((_file, _args, { cwd }) => {
    child.stdin.on("data", chunk => { child.prompt += chunk; });
    child.stdin.on("finish", () => {
      if (output === undefined) return;
      edit?.(cwd);
      child.stdout.write(output.slice(0, 10));
      child.stdout.write(output.slice(10));
      child.emit("close", exit);
    });
    return child;
  });
  return child;
}

describe("give_to_coder", () => {
  it.each([
    ["local-ollama", undefined, "codex"],
    ["codex-cli", undefined, "codex"],
    ["claude-code", undefined, "claude"],
    ["local-ollama", "Claude Code", "claude"],
    ["claude-code", "Codex", "codex"],
  ] as const)("uses a clean disposable workspace for %s with %s", async (driverId, who, program) => {
    let contents: string[] = [], original = "";
    const child = fake(program === "claude" ? claude : codex, cwd => {
      contents = readdirSync(cwd);
      original = readFileSync(join(cwd, "main.ts"), "utf8");
      writeFileSync(join(cwd, "main.ts"), "edited");
      mkdirSync(join(cwd, "src"));
      writeFileSync(join(cwd, "src", "new.ts"), "added");
    });
    const input = { ...request, who };
    const context = { ...ctx, driverId };
    expect(await resolveCoder(input, context)).toBe(program === "claude" ? "Claude Code" : "Codex");
    const expectedStamp = await coderStamp(input, context);
    expect(spawn).not.toHaveBeenCalled();
    const answer = await give(input, { ...context, expectedStamp });
    expect(answer.ok).toBe(true);
    expect(answer.text).toContain("Done [REDACTED]");
    expect(answer.text).toContain("src/new.ts");
    expect(answer.text).toContain("main.ts");
    expect(answer.text).not.toMatch(/canary|diagnostic/);
    expect(spawn).toHaveBeenCalledOnce();
    const [executable, args, options] = spawn.mock.calls[0];
    expect(executable).toBe(join(launchers, program));
    expect(args).toEqual(program === "claude" ? ["-p", "--output-format", "json", "--no-session-persistence"]
      : ["exec", "--json", "--ephemeral", "--skip-git-repo-check", "-"]);
    expect(options.shell).toBe(false);
    expect(options.env).toEqual({ HOME: expect.any(String), PATH: "/usr/local/bin:/usr/bin:/bin", NODE_ENV: "production" });
    expect(child.prompt).toBe("Fix $(example)\n[REDACTED]");
    expect(contents).toEqual(["main.ts"]);
    expect(original).toBe("before");
    expect(existsSync(options.cwd)).toBe(false);
    expect(existsSync(options.env.HOME)).toBe(false);
    expect(readFileSync(join(source, "main.ts"), "utf8")).toBe("edited");
    expect(readFileSync(join(source, "src", "new.ts"), "utf8")).toBe("added");
    expect(readFileSync(join(source, "AGENTS.md"), "utf8")).toBe("private");
    const trash = join(root, "projects", ".switchyard-trash");
    const [backup] = readdirSync(trash);
    expect(answer.text).toContain(backup);
    expect(readFileSync(join(trash, backup, "main.ts"), "utf8")).toBe("before");
  });

  it("can start a new project using the only configured helper, respecting explicit choices", async () => {
    unlinkSync(join(launchers, "codex"));
    expect((await give({ ...request, who: "Codex" }, ctx)).ok).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
    fake(claude, cwd => writeFileSync(join(cwd, "main.ts"), "created"));
    const input = { ...request, folder: "Projects/new" };
    const expectedStamp = await coderStamp(input, ctx);
    expect(existsSync(join(root, "projects", "new"))).toBe(false);
    const result = await give(input, { ...ctx, expectedStamp });
    expect(result.ok).toBe(true);
    expect(spawn.mock.calls[0][0]).toBe(join(launchers, "claude"));
    expect(readFileSync(join(root, "projects", "new", "main.ts"), "utf8")).toBe("created");
  });

  it("requires the pinned user, role, scope, writable grant and isolated launcher directory", async () => {
    for (const change of [{ actorId: "other" }, { role: "viewer" }, { role: "editor" },
      { organizationId: "another" }, { projectId: "other" }] as const) {
      expect((await give(request, { ...ctx, ...change })).ok).toBe(false);
    }
    configure(false);
    expect((await give(request, ctx)).ok).toBe(false);
    configure();
    vi.stubEnv("SWITCHYARD_AGENT_CLI_DIR", launchers);
    for (const dir of ["", "relative", join(root, "missing")]) {
      vi.stubEnv("SWITCHYARD_AGENT_CODER_DIR", dir);
      expect((await give(request, ctx)).ok).toBe(false);
    }
    expect(spawn).not.toHaveBeenCalled();
  });

  it("blocks forged helper names, invalid inputs and folder escapes before launching", async () => {
    for (const change of [{ who: "../bin" }, { who: "constructor" }, { who: ["Codex"] },
      { folder: "Projects/../bin" }, { folder: "Projects/.config" }, { folder: root }, { folder: "Other" },
      { folder: "a".repeat(81) }, { job: "" }, { job: "secret-canary" }, { job: "a".repeat(20_001) }]) {
      expect((await give({ ...request, ...change }, ctx)).ok).toBe(false);
    }
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each(["provider", "launcher", "grant", "source", "file list"])("rejects a changed %s after review", async target => {
    const expectedStamp = await coderStamp(request, ctx);
    expect(expectedStamp).toMatch(/^[0-9a-f]{64}$/);
    if (target === "provider") unlinkSync(join(launchers, "codex"));
    if (target === "launcher") writeFileSync(join(launchers, "codex"), "changed");
    if (target === "source") writeFileSync(join(source, "main.ts"), "new content");
    if (target === "file list") writeFileSync(join(source, "added.ts"), "new content");
    if (target === "grant") {
      const path = join(root, "other");
      mkdirSync(path);
      vi.stubEnv("AGENT_OWNER_FOLDERS", JSON.stringify([
        { name: "Projects", path, projectId: "p", organizationId: "o", write: true },
      ]));
    }
    await expect(give(request, { ...ctx, expectedStamp })).rejects.toMatchObject({ status: 409 });
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each(["AGENTS.md", "AGENTS.override.md", "claude.md", "CLAUDE.local.md", "SKILL.md", ".git", ".codex", ".env",
    "hardlink", "junction", "deletion"])(
    "rejects the complete output before saving any changes for %s", async attack => {
      const outside = join(root, "outside");
      writeFileSync(outside, "unrelated");
      fake(codex, cwd => {
        writeFileSync(join(cwd, "a.txt"), "would be new");
        if (attack === "hardlink") linkSync(outside, join(cwd, "link"));
        else if (attack === "junction") symlinkSync(source, join(cwd, "linked"), "junction");
        else if (attack === "deletion") unlinkSync(join(cwd, "main.ts"));
        else writeFileSync(join(cwd, attack), "unsafe");
      });
      const result = await give(request, ctx);
      expect(result.ok).toBe(false);
      expect(result.text).not.toContain("unsafe");
      expect(readFileSync(outside, "utf8")).toBe("unrelated");
      expect(readFileSync(join(source, "main.ts"), "utf8")).toBe("before");
      expect(readFileSync(join(source, "AGENTS.md"), "utf8")).toBe("private");
      expect(existsSync(join(source, "a.txt"))).toBe(false);
      expect(existsSync(spawn.mock.calls[0][2].cwd)).toBe(false);
    });

  it("preserves a newer owner edit made while the helper was working", async () => {
    fake(codex, cwd => {
      writeFileSync(join(cwd, "a.txt"), "another change");
      writeFileSync(join(cwd, "main.ts"), "helper");
      writeFileSync(join(source, "main.ts"), "newer owner edit");
    });
    expect((await give(request, ctx)).ok).toBe(false);
    expect(readFileSync(join(source, "main.ts"), "utf8")).toBe("newer owner edit");
    expect(existsSync(join(source, "a.txt"))).toBe(false);
  });

  it("rechecks the grant after the helper finishes and before changing files", async () => {
    fake(codex, cwd => {
      writeFileSync(join(cwd, "main.ts"), "helper");
      configure(false);
    });
    const answer = await give(request, ctx);
    expect(answer.ok).toBe(false);
    expect(answer.text).toContain("No files saved.");
    expect(readFileSync(join(source, "main.ts"), "utf8")).toBe("before");
  });

  it("skips links and generated dependencies and keeps unmodified files out of the backup folder", async () => {
    symlinkSync(launchers, join(source, "linked"), "junction");
    mkdirSync(join(source, "node_modules"));
    let contents: string[] = [];
    fake(codex, cwd => { contents = readdirSync(cwd); });
    const answer = await give(request, ctx);
    expect(contents).toEqual(["main.ts"]);
    expect(answer.ok).toBe(true);
    expect(answer.text).toContain("No files saved.");
    expect(existsSync(join(root, "projects", ".switchyard-trash"))).toBe(false);
    expect(existsSync(join(launchers, "codex"))).toBe(true);
  });

  it.each(["source", "output"])("bounds the size of the %s tree before saving any changes", async tree => {
    const enlarge = (cwd: string) => truncateSync(join(cwd, "main.ts"), 32 * 1024 * 1024 + 1);
    if (tree === "source") enlarge(source);
    else fake(codex, enlarge);
    const answer = await give(request, ctx);
    expect(answer.ok).toBe(false);
    expect(spawn).toHaveBeenCalledTimes(tree === "source" ? 0 : 1);
    if (tree === "output") expect(readFileSync(join(source, "main.ts"), "utf8")).toBe("before");
  });

  it("does not start a cancelled request or return its private cancellation reason", async () => {
    controller.abort("secret-canary");
    await expect(give(request, ctx)).rejects.toMatchObject({ name: "AbortError", message: "Turn cancelled." });
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    ["Codex", codex.split("\n").slice(0, -1).join("\n"), 0],
    ["Codex", codex + "\n" + '{"type":"turn.failed"}', 0],
    ["Codex", codex, 1],
    ["Claude Code", '{"type":"result","subtype":"success","is_error":true,"result":"secret-canary"}', 0],
    ["Claude Code", "diagnostic secret-canary", 0],
  ] as const)("discards failed or incomplete %s runs without retrying", async (who, output, code) => {
    fake(output, cwd => writeFileSync(join(cwd, "main.ts"), "partial"), code);
    const result = await give({ ...request, who }, ctx);
    expect(result.ok).toBe(false);
    expect(result.text).not.toMatch(/canary|diagnostic/);
    expect(readFileSync(join(source, "main.ts"), "utf8")).toBe("before");
    expect(spawn).toHaveBeenCalledOnce();
    expect(existsSync(spawn.mock.calls[0][2].cwd)).toBe(false);
  });

  it.each(["abort", "timeout", "overflow"])("stops a running helper on %s and discards the workspace", async reason => {
    vi.useFakeTimers();
    const child = fake(undefined);
    const result = give(request, ctx);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    const { cwd } = spawn.mock.calls[0][2];
    writeFileSync(join(cwd, "main.ts"), "partial");
    if (reason === "abort") {
      controller.abort("secret-canary");
      await expect(result).rejects.toMatchObject({ name: "AbortError", message: "Turn cancelled." });
    } else {
      if (reason === "timeout") await vi.advanceTimersByTimeAsync(270_000);
      else child.stdout.write(Buffer.alloc(1024 * 1024 + 1));
      expect((await result).ok).toBe(false);
    }
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    expect(existsSync(cwd)).toBe(false);
    expect(readFileSync(join(source, "main.ts"), "utf8")).toBe("before");
  });
});
