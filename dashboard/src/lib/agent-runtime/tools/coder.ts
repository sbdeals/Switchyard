import "server-only";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, mkdtemp, open, opendir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { canAdministerWorkspace } from "../../workspace-access";
import { AgentError, conflict, forbidden } from "../errors";
import type { ToolContext, ToolHandlers, ToolInput, ToolResult } from "./contract";
import { entryInfo, ownerEntryAllowed, ownerFolderStamp, readOwnerBytes, resolveOwnerPath, saveOwnerBytes } from "./owner-paths";

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 2_000;
const MAX_OUTPUT = 1024 * 1024;
const TIMEOUT_MS = 270_000;
const failed = (text: string): ToolResult => ({ ok: false, text });

// These are dedicated editing launchers, separate from the read-only chat
// drivers. The operator supplies OS isolation, provider access and a clean
// signed-in profile. Only the disposable working copy may be mounted writable.
const coders = {
  Codex: ["codex", "exec", "--json", "--ephemeral", "--skip-git-repo-check", "-"],
  "Claude Code": ["claude", "-p", "--output-format", "json", "--no-session-persistence"],
} as const;
type Coder = keyof typeof coders;

async function launcherFor(ctx: ToolContext, who?: Coder) {
  const dir = process.env.SWITCHYARD_AGENT_CODER_DIR;
  if (!dir || !isAbsolute(dir)) return;
  const preferred: Coder[] = ctx.driverId === "claude-code" ? ["Claude Code", "Codex"] : ["Codex", "Claude Code"];
  for (const name of who ? [who] : preferred) {
    const [program, ...args] = coders[name];
    const launcher = join(/* turbopackIgnore: true */ dir, program);
    try {
      const info = await lstat(/* turbopackIgnore: true */ launcher);
      if (!info.isFile() || info.nlink !== 1 || await realpath(/* turbopackIgnore: true */ launcher) !== launcher) continue;
      await access(/* turbopackIgnore: true */ launcher, constants.X_OK);
      return { name, launcher, args, identity: [info.dev, info.ino, info.size, info.ctimeMs, info.mtimeMs] };
    } catch { /* Missing launcher. Never retry another provider after dispatch. */ }
  }
}

async function plan({ who, folder, job }: ToolInput, ctx: ToolContext) {
  if (ctx.signal.aborted) throw new DOMException("Turn cancelled.", "AbortError");
  if (!ctx.actorId || process.env.SWITCHYARD_AGENT_CLI_USER_ID !== ctx.actorId ||
    !canAdministerWorkspace(ctx.role) || ctx.snapshot.scope.projectId !== ctx.projectId) forbidden();
  if (typeof folder !== "string" || !folder.trim() || folder.length > 80 ||
    typeof job !== "string" || !job.trim() || job.length > 20_000 || job.includes("\0") ||
    (who !== undefined && who !== "Codex" && who !== "Claude Code")) {
    throw new AgentError(400, "Specify a writable folder, a job and optionally Codex or Claude Code.");
  }
  const coder = await launcherFor(ctx, who);
  if (!coder) throw new AgentError(409, "Configure an isolated coding launcher in SWITCHYARD_AGENT_CODER_DIR for this provider.");
  const grant = await ownerFolderStamp(ctx, folder).catch(() => {
    if (ctx.signal.aborted) throw new DOMException("Turn cancelled.", "AbortError");
    throw new AgentError(409, "Choose a granted, writable folder in this project.");
  });
  const prompt = ctx.redact(job);
  if (!prompt.trim() || /^\s*(?:\[REDACTED\]\s*)+$/.test(prompt)) {
    throw new AgentError(400, "Provide a coding job without credentials or private values.");
  }
  const target = createHash("sha256").update(JSON.stringify([ctx.actorId, grant, coder, prompt])).digest("hex");
  return { ...coder, target, grant, folder, prompt };
}

/** Resolve automatic choices before review so the provider appears in the approved input. */
export async function resolveCoder(input: ToolInput, ctx: ToolContext): Promise<string> {
  return (await plan(input, ctx)).name;
}

// Bind review to the exact bytes the provider can see. Never include paths or
// file contents in the persisted fingerprint. A new folder stays absent until save.
async function prepare(input: ToolInput, ctx: ToolContext) {
  const coder = await plan(input, ctx);
  const { folder } = coder;
  try {
    const root = await resolveOwnerPath(ctx, folder, folder.includes("/") ? "destination" : "write-directory");
    const before = await entryInfo(root) ? await snapshot(ctx, root, folder) : new Map<string, Buffer>();
    const manifest = Array.from(before, ([file, data]) => [file, createHash("sha256").update(data).digest("hex")]);
    const stamp = createHash("sha256").update(coder.target).update(JSON.stringify(manifest.sort())).digest("hex");
    return { ...coder, before, stamp };
  } catch {
    if (ctx.signal.aborted) throw new DOMException("Turn cancelled.", "AbortError");
    throw new AgentError(409, "Check the writable folder and the coding limits (2,000 entries, 32 MiB).");
  }
}

export async function coderStamp(input: ToolInput, ctx: ToolContext): Promise<string> {
  return (await prepare(input, ctx)).stamp;
}

/** Read only the terminal report. Never relay a command, diagnostic or partial response. */
function report(name: Coder, output: string): string {
  const invalid = new Error("Incomplete coding report.");
  if (name === "Claude Code") {
    const frame = JSON.parse(output);
    if (frame?.type === "result" && frame.subtype === "success" && frame.is_error === false && !frame.error &&
      typeof frame.result === "string" && frame.result.trim()) return frame.result.trim();
  } else {
    let last = "", complete = false;
    for (const line of output.trim().split(/\r?\n/)) {
      const frame = JSON.parse(line);
      if (complete || frame?.error || !["thread.started", "turn.started", "item.started", "item.updated",
        "item.completed", "turn.completed"].includes(frame?.type)) throw invalid;
      if (frame.type === "turn.completed") complete = true;
      if (frame.type === "item.completed" && frame.item?.type === "agent_message") {
        last = typeof frame.item.text === "string" ? frame.item.text.trim() : "";
      }
    }
    if (complete && last) return last;
  }
  throw invalid;
}

function run(launcher: string, args: string[], home: string, cwd: string, job: string, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    const group = process.platform !== "win32";
    const child = spawn(/* turbopackIgnore: true */ launcher, args, {
      cwd, shell: false, windowsHide: true, detached: group, stdio: ["pipe", "pipe", "ignore"],
      env: { HOME: home, PATH: "/usr/local/bin:/usr/bin:/bin", NODE_ENV: "production" },
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let finished = false;
    const finish = () => {
      if (finished) return false;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      return true;
    };
    const cancel = () => {
      if (!finish()) return;
      child.stdin.destroy();
      child.stdout.destroy();
      try {
        if (group && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch { /* Already stopped. */ }
      reject(new Error("Coding job stopped."));
    };
    const timer = setTimeout(cancel, TIMEOUT_MS);
    child.on("error", cancel);
    child.stdin.on("error", cancel);
    child.stdout.on("error", cancel);
    child.stdout.on("data", (chunk: Buffer) => {
      if (finished) return;
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT) cancel();
      else chunks.push(chunk);
    });
    child.once("close", code => {
      if (!finish()) return;
      if (code === 0) resolve(Buffer.concat(chunks).toString("utf8"));
      else reject(new Error("Coding job failed."));
    });
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    else child.stdin.end(job);
  });
}

/** Treat even a successfully completed helper's entire output tree as untrusted. */
async function readOutput(file: string, remaining: number, signal: AbortSignal) {
  const invalid = new Error("Invalid output file.");
  if (await realpath(file) !== file) throw invalid;
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > remaining) throw invalid;
    const data = Buffer.alloc(stat.size);
    for (let offset = 0; offset < data.length;) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(data, offset, Math.min(1024 * 1024, data.length - offset));
      if (!bytesRead) throw invalid;
      offset += bytesRead;
    }
    const current = await handle.stat();
    if (current.nlink !== 1 || current.size !== stat.size || current.ctimeMs !== stat.ctimeMs ||
      current.mtimeMs !== stat.mtimeMs || await realpath(file) !== file) throw invalid;
    return data;
  } finally {
    await handle.close();
  }
}

// Before launch, read through the grant for *each* file. Afterwards, scan
// only the scratch tree. Validate all outputs before saving the first change.
async function snapshot(ctx: ToolContext, root: string, grant?: string) {
  const files = new Map<string, Buffer>();
  let entries = 0, remaining = MAX_BYTES;
  async function walk(dir: string, prefix: string, depth: number) {
    ctx.signal.throwIfAborted();
    if (depth > 24 || await realpath(dir) !== dir) throw new Error("Invalid folder.");
    const children = await opendir(dir);
    for await (const child of children) {
      ctx.signal.throwIfAborted();
      if (++entries > MAX_ENTRIES) throw new Error("Folder too large.");
      if (child.isDirectory() && ["node_modules", "__pycache__"].includes(child.name)) continue;
      if (!ownerEntryAllowed(child.name, true) || !(child.isFile() || child.isDirectory())) {
        if (grant) continue;
        throw new Error("Unsupported output.");
      }
      const relative = prefix + child.name;
      const path = join(dir, child.name);
      if (child.isDirectory()) {
        const next = grant ? await resolveOwnerPath(ctx, `${grant}/${relative}`, "directory") : path;
        await walk(next, relative + "/", depth + 1);
      } else {
        const data = grant ? await readOwnerBytes(ctx, `${grant}/${relative}`, remaining)
          : await readOutput(path, remaining, ctx.signal);
        remaining -= data.length;
        if (remaining < 0) throw new Error("Folder too large.");
        files.set(relative, data);
      }
    }
  }
  await walk(root, "", 0);
  return files;
}

export const coderTools: ToolHandlers = {
  async give_to_coder(input, ctx) {
    const { signal } = ctx;
    const coder = await prepare(input, ctx).catch(error => {
      if (error instanceof AgentError) return failed(error.message);
      throw error;
    });
    if (!("stamp" in coder)) return coder;
    if (ctx.expectedStamp !== undefined && ctx.expectedStamp !== coder.stamp) conflict();
    const { folder, before } = coder;
    const saved: string[] = [];
    const summary = () => ctx.redact(saved.length
      ? `Saved ${saved.length} ${saved.length === 1 ? "file" : "files"} in ${folder}.\n${saved.slice(0, 30).join("\n")}${saved.length > 30 ? "\n…" : ""}`
      : "No files saved.");
    let temp: string | undefined;
    let problem = "Could not prepare the disposable coding folder.";
    try {
      signal.throwIfAborted();
      temp = await mkdtemp(join(tmpdir(), "switchyard-coder-"));
      const home = await realpath(temp);
      const cwd = join(home, "project");
      await mkdir(cwd, { mode: 0o700 });
      for (const [relative, data] of before) {
        signal.throwIfAborted();
        const file = join(cwd, relative);
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        await writeFile(file, data, { flag: "wx", mode: 0o600 });
      }
      if ((await plan(input, ctx)).target !== coder.target) conflict();
      problem = `${coder.name} did not return a complete report within the job limits. Check the launcher and sign-in.`;
      const output = await run(coder.launcher, coder.args, home, cwd, coder.prompt, signal);
      const message = ctx.redact(report(coder.name, output)).slice(0, 5_000);
      problem = "The coding output contained unsupported files, links or excessive data.";
      const after = await snapshot(ctx, cwd);
      for (const file of before.keys()) {
        if (!after.has(file)) return failed("The job attempted to delete or move a file. No edits were saved.");
      }
      problem = "A file changed during the job or could not be saved. Review the folder before retrying.";
      if (await ownerFolderStamp(ctx, folder) !== coder.grant) return failed(`${problem} ${summary()}`);
      const changes = Array.from(after).filter(([file, data]) => !before.get(file)?.equals(data));
      // Check all destinations before the first save. A racing editor can
      // still change a file later, so each save checks its own precondition too.
      for (const [relative] of changes) {
        const ref = `${folder}/${relative}`;
        const original = before.get(relative);
        if (original ? !(await readOwnerBytes(ctx, ref)).equals(original)
          : await entryInfo(await resolveOwnerPath(ctx, ref, "destination"))) return failed(`${problem} ${summary()}`);
      }
      for (const [relative, data] of changes) {
        signal.throwIfAborted();
        const { backup } = await saveOwnerBytes(ctx, `${folder}/${relative}`, data, before.get(relative) ?? null);
        saved.push(backup ? `${relative} (prior version in ${backup})` : relative);
      }
      return { ok: true, text: `${summary()}\n\n${coder.name} report (unverified)\n${message}` };
    } catch (error) {
      if (signal.aborted) throw new DOMException("Turn cancelled.", "AbortError");
      if (error instanceof AgentError && error.status === 409) throw error;
      return failed(`${problem} ${summary()}`);
    } finally {
      if (temp) await rm(temp, { recursive: true, force: true, maxRetries: 2 });
    }
  },
};
