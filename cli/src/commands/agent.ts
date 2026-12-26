import spawn from "cross-spawn";

import { run } from "../core/docker.js";
import { UserError } from "../core/errors.js";
import { askConfirm, p } from "../core/prompts.js";

export const agents = {
  codex: { name: "OpenAI Codex", pkg: "@openai/codex" },
  claude: { name: "Claude Code", pkg: "@anthropic-ai/claude-code" },
};

type Agent = keyof typeof agents;

/** Only report a version number. A failing shim can print arbitrary diagnostics. */
export async function agentVersion(agent: Agent): Promise<string | undefined> {
  const result = await run(agent, ["--version"], { shell: process.platform === "win32" });
  if (result.code !== 0) return undefined;
  return result.stdout.match(/\b\d+\.\d+\.\d+\b/)?.[0] ?? "installed";
}

export async function agentCommand(agent: Agent, args: string[]): Promise<void> {
  const { name, pkg } = agents[agent];
  if (!await agentVersion(agent)) {
    const install = `npm install -g ${pkg}`;
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw new UserError(`${name} CLI not found. Install it with ${install}`);
    }
    if (!await askConfirm({ message: `${name} CLI not found. Install it now? (${install})`, initialValue: true })) {
      p.cancel(`Install it later with ${install}`);
      return;
    }
    // npm diagnostics can contain private registry URLs or credentials.
    p.log.info(`Installing ${name}…`);
    const { code } = await run("npm", ["install", "-g", pkg], { shell: process.platform === "win32" });
    if (code !== 0) throw new UserError(`npm install failed. Install manually with ${install}`);
  }

  // User-provided arguments must stay separate, including with Windows npm shims.
  process.exitCode = await new Promise<number>((resolve) => {
    const child = spawn(agent, args, { stdio: "inherit" });
    child.on("error", () => resolve(127));
    child.on("close", (code) => resolve(code ?? 1));
  });
}
