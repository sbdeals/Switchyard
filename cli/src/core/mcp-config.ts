import { applyEdits, findNodeAtLocation, modify, parseTree, type ParseError } from "jsonc-parser";
import { getStaticTOMLValue, parseTOML, type AST } from "toml-eslint-parser";

import { UserError } from "./errors.js";

// Only these two settings belong to Switchyard. Leave users' environment,
// approval rules and timeouts alone. Authentication happens at run time.
const server = { command: "switchyard", args: ["mcp", "serve"] };
const table = ["mcp_servers", "switchyard"];
const fields = Object.entries(server);
const newlines = (text: string) => text.includes("\r\n") ? "\r\n" : "\n";

function conflict(): never {
  throw new UserError("The existing Switchyard MCP entry conflicts with a stdio server. Review it before retrying. No file changed.");
}

function reviewAccess(): never {
  throw new UserError("The existing Switchyard entry limits access or uses an unknown launcher. Review it manually before enabling owner access. No file changed.");
}

// A partial profile can still identify a restricted connection. Inspect only
// variable names, never the user's credentials.
const accessVariables = new Set([
  "SWITCHYARD_TEAM_TOKEN", "SWITCHYARD_SESSION_COOKIE", "SWITCHYARD_MCP_TOKEN",
  "SWITCHYARD_MCP_READ_ONLY", "SWITCHYARD_MCP_URL",
]);
function checkVariable(name: unknown): void {
  if (typeof name !== "string" || accessVariables.has(name.toUpperCase())) reviewAccess();
}

// Owner setup may fill an empty entry or migrate a known owner invocation.
// Never infer access from individual words in a wrapper or a partial command.
function ownerInstalled(command: unknown, args: unknown[] = []): boolean {
  if (command === undefined && !args.length) return false;
  const ownerArgs = (argv: unknown[]) => argv.length === server.args.length &&
    server.args.every((arg, i) => argv[i] === arg);
  if (command === server.command && ownerArgs(args)) return true;
  if (command === "npx") {
    const start = args[0] === "-y" || args[0] === "--yes" ? 1 : 0;
    if (args[start] === "switchyard-cli" && ownerArgs(args.slice(start + 1))) return false;
  }
  reviewAccess();
}

function parse(text: string) {
  try {
    return parseTOML(text, { tomlVersion: "1.1" });
  } catch {
    // Parse diagnostics can contain credentials from unrelated fields.
    throw new UserError("Cannot safely update Codex config.toml. Check for invalid TOML or duplicate keys or tables. No file changed.");
  }
}

/** Edit source ranges, never reserialize user TOML or infer tables from lines. */
export function mergeCodexConfig(source: string): string {
  const bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = source.slice(bom.length);
  const eol = newlines(text);
  const ast = parse(text);
  const existing = new Map<string, AST.TOMLContentNode>();
  const edits: { start: number; end: number; value: string }[] = [];
  let insert: ((lines: string[]) => void) | undefined;

  function appendAfter(end: number, lines: string[]) {
    const next = text.indexOf("\n", end); // keep trailing inline comments
    const start = next < 0 ? text.length : next + 1;
    edits.push({ start, end: start, value: (next < 0 ? eol : "") + lines.join(eol) + eol });
  }

  // Accept quoted names, dotted keys, and inline tables as well as [mcp_servers.switchyard].
  function visit(container: AST.TOMLTopLevelTable | AST.TOMLTable | AST.TOMLInlineTable, path: string[]) {
    const prefix = table.slice(path.length).join(".");
    const dotted = prefix ? prefix + "." : "";
    if (container.type === "TOMLInlineTable") {
      const start = container.range[0] + 1;
      insert = (lines) => edits.push({
        start, end: start,
        value: lines.map((line) => dotted + line).join(", ") + (container.body.length ? ", " : ""),
      });
    } else if (container.type === "TOMLTable" && !prefix) {
      insert = (lines) => appendAfter(container.range[1], lines);
    }
    for (const item of container.body) {
      const keys = [...path, ...getStaticTOMLValue(item.key)];
      if (keys[0] !== table[0] || (keys.length > 1 && keys[1] !== table[1])) continue;
      const field = keys[2];
      if (field === "url" || field === "bearer_token_env_var") conflict();
      if (field && ["command", "args", "type", "env_vars"].includes(field) &&
          (keys.length !== 3 || item.type === "TOMLTable")) conflict();
      if (field === "env") {
        if (keys.length > 3) checkVariable(keys[3]);
        else {
          const env = item.type === "TOMLTable" ? item : item.value;
          if (env.type !== "TOMLTable" && env.type !== "TOMLInlineTable") conflict();
          for (const prop of env.body) checkVariable(getStaticTOMLValue(prop.key)[0]);
        }
      }
      if (item.type === "TOMLTable") {
        if (keys.length > 2) continue;
        if (item.kind === "array") conflict();
        visit(item, keys);
      } else if (keys.length <= 2) {
        if (item.value.type !== "TOMLInlineTable") conflict();
        visit(item.value, keys);
      } else {
        if (field === "type" && (item.value.type !== "TOMLValue" || item.value.value !== "stdio")) conflict();
        if (keys.length === 3) existing.set(keys[2]!, item.value);
        if (!insert) insert = (lines) => appendAfter(item.range[1], lines.map((line) => dotted + line));
      }
    }
  }
  visit(ast.body[0], []);

  const command = existing.get("command");
  const args = existing.get("args");
  const envVars = existing.get("env_vars");
  if (envVars && envVars.type !== "TOMLArray") conflict();
  for (const name of envVars?.elements ?? []) checkVariable(name.type === "TOMLValue" ? name.value : conflict());
  if ((command && command.type !== "TOMLValue") || (args && args.type !== "TOMLArray")) conflict();
  if (ownerInstalled(command?.value, args?.elements.map(arg => arg.type === "TOMLValue" ? arg.value : conflict()))) return source;

  const missing: string[] = [];
  for (const [key, value] of fields) {
    const node = existing.get(key);
    const literal = Array.isArray(value)
      ? `[${value.map((v) => JSON.stringify(v)).join(", ")}]`
      : JSON.stringify(value);
    if (!node) {
      missing.push(`${key} = ${literal}`);
      continue;
    }
    const [start, end] = node.range;
    // Preserve even comments between the elements of a legacy args array.
    const comments = ast.comments.filter((c) => c.range[0] > start && c.range[1] <= end);
    const replacement = comments.length
      ? ["[", ...comments.map((c) => "  " + text.slice(...c.range)), "  " + literal.slice(1, -1), "]"].join(eol)
      : literal;
    edits.push({ start, end, value: replacement });
  }
  if (missing.length) {
    if (insert) insert(missing);
    else {
      const separator = !text ? "" : text.endsWith("\n") ? eol : eol + eol;
      const block = [`[${table.join(".")}]`, ...missing, ""].join(eol);
      edits.push({ start: text.length, end: text.length, value: separator + block });
    }
  }
  if (!edits.length) return source;
  let result = text;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    result = result.slice(0, edit.start) + edit.value + result.slice(edit.end);
  }
  parse(result);
  return bom + result;
}

/** Claude project files and Cursor user settings share the mcpServers shape. */
export function mergeJsonConfig(source: string): string {
  const eol = newlines(source);
  if (!source.trim()) return JSON.stringify({ mcpServers: { switchyard: server } }, null, 2) + eol;
  const errors: ParseError[] = [];
  const root = parseTree(source, errors, { allowTrailingComma: true });
  if (errors.length || root?.type !== "object") {
    throw new UserError("Cannot safely update the MCP config. Check the existing JSON. No file changed.");
  }
  const path = ["mcpServers", "switchyard"];
  const servers = findNodeAtLocation(root, ["mcpServers"]);
  const entry = findNodeAtLocation(root, path);
  // The JSON editor locates the first occurrence, while clients may use the
  // last. Refuse ambiguous launch settings instead of reporting false success.
  for (const [node, keys] of [[root, ["mcpServers"]], [servers, ["switchyard"]],
    [entry, ["command", "args", "url", "type", "env", "env_vars"]]] as const) {
    for (const key of keys) {
      if ((node?.children?.filter((prop) => prop.children?.[0]?.value === key).length ?? 0) > 1) conflict();
    }
  }
  const type = findNodeAtLocation(root, [...path, "type"]);
  if ((type && type.value !== "stdio") || (servers && servers.type !== "object") || (entry && entry.type !== "object") ||
      findNodeAtLocation(root, [...path, "url"]) || findNodeAtLocation(root, [...path, "bearer_token_env_var"])) conflict();
  const opts = { formattingOptions: { insertSpaces: true, tabSize: 2, eol } };
  if (!entry) return applyEdits(source, modify(source, path, server, opts));
  const command = findNodeAtLocation(root, [...path, "command"]);
  const args = findNodeAtLocation(root, [...path, "args"]);
  const env = findNodeAtLocation(root, [...path, "env"]);
  const envVars = findNodeAtLocation(root, [...path, "env_vars"]);
  if ((env && env.type !== "object") || (envVars && envVars.type !== "array")) conflict();
  for (const prop of env?.children ?? []) checkVariable(prop.children?.[0]?.value);
  for (const name of envVars?.children ?? []) checkVariable(name.value);
  if ((command && command.type !== "string") || (args && args.type !== "array")) conflict();
  if (ownerInstalled(command?.value, args?.children?.map(arg => arg.value))) return source;
  for (const [key, value] of fields) {
    source = applyEdits(source, modify(source, [...path, key], value, opts));
  }
  return source;
}
