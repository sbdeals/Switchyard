/** What Claude Code and Codex say while they work: one line of JSON for each thing. */
import type { CoderId } from "./types";

export interface Heard {
  /** The name of this conversation, to go on with it later. */
  session?: string;
  /** What it does right now, for the owner: "Writing index.html". */
  doing?: string;
  /** Its newest words. The last ones are its report. */
  said?: string;
  /** Why it stopped before it was finished, in its own words. */
  problem?: string;
  /** Codex can finish a turn after a refused edit. A successful retry clears this. */
  patchFailed?: boolean;
}

type Thing = Record<string, unknown>;
const thing = (value: unknown): Thing => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Thing : {});
const list = (value: unknown): Thing[] => (Array.isArray(value) ? value.map(thing) : []);
const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);
const short = (value: string): string => { const line = value.replace(/\s+/g, " "); return line.length > 80 ? `${line.slice(0, 79)}…` : line; };
const file = (path: unknown): string => text(path)?.split(/[\\/]/).at(-1) ?? "a file";
const unknownReason = "It stopped without saying why.";

/** Codex says how it runs a command: /bin/sh -lc "cd /workspace/shop && npm test". The owner wants to know what. */
function plainCommand(command: string): string {
  const [, single, double, bare] = /^\S*sh -l?c (?:'([\s\S]*)'|"([\s\S]*)"|([\s\S]*))$/.exec(command) ?? [];
  return (single ?? double?.replace(/\\(["\\$`])/g, "$1") ?? bare ?? command).replace(/(\/opt\/data)?\/workspace\//g, "");
}

/** Its tools, in the owner's words. The others say nothing about the job. */
const CLAUDE_DOES: Record<string, (input: Thing) => string> = {
  Write: ({ file_path }) => `Writing ${file(file_path)}`,
  Edit: ({ file_path }) => `Writing ${file(file_path)}`,
  Read: ({ file_path }) => `Reading ${file(file_path)}`,
  Bash: ({ command, description }) => text(description) ?? `Running ${plainCommand(text(command) ?? "a command")}`,
  Grep: () => "Searching its files",
  Glob: () => "Searching its files",
  WebSearch: () => "Looking something up",
  WebFetch: () => "Looking something up",
};

function hearClaude(line: Thing): Heard {
  if (line.type === "system" && line.subtype === "init") return { session: text(line.session_id) };
  if (line.type === "result") {
    if (!line.is_error) return { said: text(line.result) };
    return { problem: text(line.result) ?? (text((line.errors as unknown[] | undefined)?.[0]) || unknownReason) };
  }
  if (line.type !== "assistant") return {};
  const heard: Heard = {};
  for (const part of list(thing(line.message).content)) {
    // It has helpers of its own. What they tell it isn't what it tells us.
    if (part.type === "text" && !line.parent_tool_use_id) heard.said = text(part.text);
    const does = part.type === "tool_use" && Object.hasOwn(CLAUDE_DOES, String(part.name)) && CLAUDE_DOES[String(part.name)];
    if (does) heard.doing = short(does(thing(part.input)));
  }
  return heard;
}

function hearCodex(line: Thing): Heard {
  if (line.type === "thread.started") return { session: text(line.thread_id) };
  if (line.type === "turn.failed") return { problem: text(thing(line.error).message) ?? unknownReason };
  if (line.type === "error") return { doing: "Trying to connect again" };
  const item = thing(line.item);
  if (line.type === "item.started" && item.type === "command_execution") {
    return { doing: short(`Running ${plainCommand(text(item.command) ?? "a command")}`) };
  }
  if (line.type !== "item.completed") return {};
  if (item.type === "file_change") {
    const patchFailed = item.status === "failed" || item.status === "declined";
    const name = file(list(item.changes)[0]?.path);
    return { patchFailed, doing: short(patchFailed ? `Couldn't write ${name}` : `Writing ${name}`) };
  }
  if (item.type === "agent_message") return { said: text(item.text) };
  return {};
}

export function hear(id: CoderId, line: string): Heard {
  let said: unknown;
  try { said = JSON.parse(line); } catch { return {}; }
  const heard = (id === "claude" ? hearClaude : hearCodex)(thing(said));
  return Object.fromEntries(Object.entries(heard).filter(([, value]) => value !== undefined));
}

/** Hears a whole job. `onDoing` is told whenever it does something else. */
export function listen(id: CoderId, onDoing: (text: string) => void): { line(line: string): void; readonly heard: Heard } {
  const heard: Heard = {};
  return {
    heard,
    line(line) {
      const more = hear(id, line);
      if (more.doing && more.doing !== heard.doing) onDoing(more.doing);
      Object.assign(heard, more);
    },
  };
}
