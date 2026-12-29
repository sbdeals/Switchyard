/** The programs that can come in, and what their owner copies for each. For the page as well, so nothing here is only for the server. */
import type { AgentKey, AgentKind } from "./keys";

export const PROGRAMS: readonly { kind: AgentKind; name: string }[] = [
  { kind: "claude-code", name: "Claude Code" },
  { kind: "codex", name: "Codex" },
  { kind: "gemini-cli", name: "Gemini CLI" },
  { kind: "cursor", name: "Cursor" },
  { kind: "t3-code", name: "T3 Code" },
  { kind: "other", name: "Another one" },
];

/** "windows" means PowerShell. The old Command Prompt reads none of these lines. */
export type System = "unix" | "windows";

/**
 * Preserve the client's approval and tool policies. Codex and Gemini can replace
 * a server on add, so show the settings for review instead of rewriting files.
 */
export function setupFor(kind: AgentKind, address: string, key: string, system: System) {
  const path = (file: string) => system === "windows" ? `%USERPROFILE%\\${file.replaceAll("/", "\\")}` : `~/${file}`;
  const headers = { Authorization: `Bearer ${key}` };
  if (kind === "claude-code") {
    // For unusual origins show the individual fields instead of a shell command.
    if (/['\r\n]/.test(address + key)) return null;
    return {
      file: path(".claude.json"),
      value: `claude mcp add --transport http --scope user switchyard '${address}' --header 'Authorization: ${headers.Authorization}'`,
    };
  }
  if (kind === "codex") {
    return {
      file: path(".codex/config.toml"),
      value: [
        "[mcp_servers.switchyard]",
        `url = ${JSON.stringify(address)}`,
        `http_headers = { Authorization = ${JSON.stringify(headers.Authorization)} }`,
        "tool_timeout_sec = 3600",
      ].join("\n"),
    };
  }
  if (kind === "gemini-cli" || kind === "cursor") {
    const server = kind === "gemini-cli" ? { httpUrl: address, headers, timeout: 3_600_000 } : { url: address, headers };
    return {
      file: path(kind === "gemini-cli" ? ".gemini/settings.json" : ".cursor/mcp.json"),
      value: JSON.stringify({ mcpServers: { switchyard: server } }, null, 2),
    };
  }
  return null;
}

/** "localhost" is another computer everywhere else. */
export const worksOnlyHere = (origin: string): boolean => /^(localhost|.+\.localhost|127(\.\d+){3}|\[::1\])$/.test(new URL(origin).hostname);

/** An encrypted way to Switchyard's own computer. At its other end the address is http://localhost with the same port. */
export const tunnelLine = (port: number, host: string | null): string => `ssh -N -L ${port}:127.0.0.1:${port} you@${host ?? "your-server"}`;

/** `known`: the projects there are, by name. Without it their number has to do. */
export function rightsText({ access, projects }: Pick<AgentKey, "access" | "projects">, known?: readonly { id: string; name: string }[]): string {
  const names = projects === "all" ? null : known?.filter(({ id }) => projects.includes(id)).map(({ name }) => name);
  if (names?.length === 0) return "sees nothing anymore, because the projects you chose for it are gone";
  const where = projects === "all" ? "all projects" : names ? new Intl.ListFormat("en").format(names) : projects.length === 1 ? "one project" : `${projects.length} projects`;
  return access === "look" ? `may look at ${where}, but change nothing` : `may work in ${where}`;
}
