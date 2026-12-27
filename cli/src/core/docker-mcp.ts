import { spawn, spawnSync } from "node:child_process";
import { homedir } from "node:os";

import { UserError } from "./errors.js";

/** This independent stdio server runs under the local OS account.
 * Docker's profile controls the tools it exposes. */
export async function runDockerMcpGateway(profile: string): Promise<void> {
  // Start from an allowlist. Even an owner client may have inherited API
  // keys, Switchyard credentials, or configuration for a different server.
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH", "HOME", "USER", "USERPROFILE", "USERNAME", "HOMEDRIVE", "HOMEPATH",
    "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "SYSTEMROOT", "COMSPEC", "PATHEXT",
    "TEMP", "TMP", "TMPDIR", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_HOST",
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const options = { cwd: homedir(), env, shell: false, windowsHide: true };
  const context = spawnSync("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], {
    ...options, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", timeout: 5_000,
  });
  const host = context.stdout?.trim() ?? "";
  const localPipe = /^npipe:\/\/\/\/\.\/pipe\/[a-z0-9_-][a-z0-9_.-]*$/i.test(host);
  const localSocket = /^unix:\/\/\/(?!\/)[^\\?#\x00-\x1f]+$/.test(host) && !host.split("/").includes("..");
  if (context.status !== 0 || !(localPipe || localSocket)) {
    throw new UserError("Docker MCP Toolkit needs a local Docker socket. Check Docker is installed and select a local context.");
  }
  // Pin the verified socket even if Docker's active context changes.
  delete env.DOCKER_CONTEXT;
  env.DOCKER_HOST = host;
  // Profile details may contain secrets. Never put them on either stream.
  const check = spawnSync("docker", ["mcp", "profile", "show", profile], {
    ...options, stdio: "ignore", timeout: 15_000,
  });
  if (check.status !== 0) {
    throw new UserError("Cannot read the Docker MCP profile. Check Docker MCP Toolkit and run `docker mcp profile list`.");
  }

  await new Promise<void>((resolve, reject) => {
    const child = spawn("docker", [
      "mcp", "gateway", "run", "--profile", profile, "--transport", "stdio", "--watch=false", "--log-calls=false",
    ], { ...options, stdio: ["inherit", "inherit", "ignore"] });
    const stop = () => child.kill();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    const fail = () => reject(new UserError("Docker MCP gateway failed. Check Docker Desktop and the selected profile."));
    child.once("error", fail);
    child.once("close", (code) => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      if (code === 0) resolve();
      else fail();
    });
  });
}
