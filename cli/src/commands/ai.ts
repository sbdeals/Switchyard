import { spawn } from "node:child_process";
import { lstat, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { Command } from "commander";
import { z } from "zod";
import { containsSwitchyardCredential } from "../../../dashboard/src/lib/credential-pattern.js";
import { adminRequest } from "../core/cluster-api.js";
import { UserError } from "../core/errors.js";
import { parsePort } from "../core/util.js";
import { probeEnvironment } from "../core/worker-machine.js";

const endpoint = z.object({
  kind: z.enum(["ollama", "compatible", "messages"]), url: z.string(), name: z.string(), model: z.string(),
});
const saved = endpoint.extend({ id: z.string(), hasKey: z.boolean() });
const view = z.object({
  models: z.array(saved), defaultId: z.string().optional(),
  projects: z.array(z.object({
    projectId: z.string(), name: z.string(), id: z.string().optional(), poolModel: z.string().optional(),
  })),
});
const discovery = view.extend({
  found: z.array(endpoint),
  drivers: z.array(z.object({ id: z.string(), name: z.string(), subscription: z.boolean(), available: z.boolean() })),
  pool: z.array(z.object({ id: z.string(), model: z.string() })),
});
const ok = z.object({ ok: z.literal(true), latencyMs: z.number().optional() });

async function readKey() {
  if (process.stdin.isTTY) throw new UserError("Pipe the key on standard input. Never include it in the command.");
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for await (const chunk of process.stdin) {
      length += chunk.length;
      if (length > 4098) throw new Error();
      chunks.push(chunk);
    }
  } catch { throw new UserError("Could not read a key of up to 4096 characters."); }
  const key = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  if (!/^[!-~]{1,4096}$/.test(key)) throw new UserError("Pipe one nonempty key without spaces.");
  return key;
}

/** Load an explicitly chosen local file in a foreground, loopback-only
 * llama.cpp process. No downloads, extra flags, login or dashboard secrets. */
async function loadGguf(input: string, { port }: { port: number }) {
  const file = resolve(input);
  if (containsSwitchyardCredential(file)) throw new UserError("Keep credentials out of model file names.");
  const alias = basename(file).slice(0, -5).replace(/[^a-z0-9_.-]/gi, "-").replace(/^[.-]+/, "").slice(0, 100) || "local-gguf";
  try {
    if (!/\.gguf$/i.test(file) || !(await lstat(file)).isFile()) throw new Error();
    const handle = await open(file, "r");
    try {
      const header = Buffer.alloc(24);
      const { bytesRead } = await handle.read(header, 0, header.length, 0);
      if (bytesRead !== header.length || !header.subarray(0, 4).equals(Buffer.from("GGUF"))) throw new Error();
    } finally {
      await handle.close();
    }
  } catch {
    throw new UserError("Choose a readable, regular .gguf model file.");
  }

  const dir = await mkdtemp(join(tmpdir(), "switchyard-gguf-"));
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn("llama-server", [
        "--model", file, "--alias", alias, "--host", "127.0.0.1", "--port", String(port),
      ], { shell: false, cwd: dir, stdio: "ignore", env: probeEnvironment() });
      let stopping = false;
      const stop = () => { stopping = true; child.kill(); };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      child.once("spawn", () => {
        console.log(`Loading ${alias} on http://127.0.0.1:${port}/v1. Keep this terminal open.`);
        console.log(port === 8080 ? "Once loaded, run switchyard ai --url <dashboard> discover or share this endpoint with switchyard join."
          : "Once loaded, add the address with switchyard ai connect or share it with switchyard join.");
      });
      child.once("error", () => reject(new UserError("Install llama.cpp with llama-server on PATH, then try again.")));
      child.once("close", code => {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        if (stopping || code === 0) resolve();
        else reject(new UserError("llama-server stopped. Check the model, available memory and port."));
      });
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function createAiCommand(): Command {
  const command = new Command("ai")
    .configureOutput({ outputError: (_, write) => write("Invalid AI command. See switchyard ai --help.\n") })
    .description("Discover, test and select AI for Switchyard and individual projects")
    .option("--url <origin>", "trusted HTTPS or loopback dashboard (or set SWITCHYARD_DASHBOARD_URL)")
    .addHelpText("after", "\nManagement requires an owner or admin SWITCHYARD_SESSION_COOKIE. Local GGUF loading works offline.");
  async function send(schema: z.ZodTypeAny, body?: { action: string; key?: string; [key: string]: unknown }) {
    if (body && containsSwitchyardCredential(JSON.stringify(body))) throw new UserError("Keep Switchyard credentials out of AI settings.");
    const value = await adminRequest(command.optsWithGlobals().url, "/api/ai/connections", body);
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new UserError("Unexpected dashboard response.");
    const text = JSON.stringify(parsed.data, null, 2);
    if (containsSwitchyardCredential(text) || (body?.key && text.includes(JSON.stringify(body.key).slice(1, -1)))) {
      throw new UserError("Unsafe dashboard response.");
    }
    console.log(text);
  }
  command.command("list").description("Show saved models and defaults as JSON").action(() => send(view));
  command.command("discover").description("Check local model servers, approved subscription CLIs and project devices")
    .option("--project <id>", "include this project's shared models")
    .action(({ project }) => send(discovery, { action: "discover", projectId: project }));
  command.command("connect <endpoint>").description("Save a model without running it. Uses OpenAI-compatible chat by default.")
    .requiredOption("--model <id>", "model ID advertised by the server")
    .option("--name <name>", "display name")
    .option("--ollama", "use Ollama's native chat format")
    .option("--messages", "use the Anthropic-compatible Messages format")
    .option("--key-stdin", "read one key from a pipe")
    .action(async (url, { model, name, ollama, messages, keyStdin }) => {
      if (ollama && messages) throw new UserError("Choose one protocol.");
      const key = keyStdin ? await readKey() : undefined;
      await send(saved, {
        action: "connect", url, kind: ollama ? "ollama" : messages ? "messages" : "compatible",
        name: name ?? (ollama ? "Ollama" : "Custom endpoint"), model, key,
      });
    });
  command.command("test <id>").description("Ask for a short reply without sending project data. May use credits.")
    .option("--project <id>", "project for a shared model")
    .action((id, { project }) => send(ok, { action: "test", id, projectId: project }));
  command.command("use <id>").description("Set the default for new sessions. Use builtin for local analysis.")
    .option("--project <id>", "override only this project")
    .action((id, { project }) => send(ok, { action: "select", id, projectId: project }));
  command.command("reset").description("Clear a project override or return Switchyard to the built-in analyzer")
    .option("--project <id>", "inherit the Switchyard default")
    .action(({ project }) => send(ok, { action: "select", id: null, projectId: project }));
  command.command("remove <id>").description("Forget a saved connection and any saved key")
    .action(id => send(ok, { action: "remove", id }));
  command.command("load <file.gguf>").description("Run a trusted GGUF file with an installed llama-server on loopback")
    .option("--port <port>", "model port", parsePort, 8080).action(loadGguf);
  return command;
}
