/** What the assistant does in its own computer, in one plain line for the owner. */
const text = (value: unknown): string => (typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "");
const short = (value: unknown, length = 60): string => {
  const all = text(value);
  return all.length > length ? `${all.slice(0, length - 1).trimEnd()}…` : all;
};
const file = (value: unknown): string => text(value).split("/").filter(Boolean).at(-1) ?? "a file";
const site = (value: unknown): string => { try { return new URL(text(Array.isArray(value) ? value[0] : value)).hostname; } catch { return "a page"; } };

type Args = Record<string, unknown>;
/** While it runs, and once it is done. Null: nothing the owner needs to see. */
type Words = (args: Args) => [doing: string, done: string] | null;

const WORDS: Record<string, Words> = {
  terminal: ({ command }) => [`Running “${short(command)}” in its own computer`, `Ran “${short(command)}” in its own computer`],
  process: () => ["Looking after a program in its own computer", "Looked after a program in its own computer"],
  execute_code: () => ["Running a small program of its own", "Ran a small program of its own"],
  read_file: ({ path }) => [`Reading ${file(path)}`, `Read ${file(path)}`],
  write_file: ({ path }) => [`Writing ${file(path)}`, `Wrote ${file(path)}`],
  patch: ({ path }) => [`Changing ${file(path)}`, `Changed ${file(path)}`],
  search_files: () => ["Looking through its files", "Looked through its files"],
  memory: ({ action, content }) => (action === "add" ? ["Remembering something", `Will remember: ${short(content, 90)}`] : ["Tidying up what it remembers", "Tidied up what it remembers"]),
  session_search: () => ["Looking through earlier conversations", "Looked through earlier conversations"],
  // Every helper has a line of its own.
  delegate_task: () => null,
  web_search: ({ query }) => [`Searching the web for “${short(query)}”`, `Searched the web for “${short(query)}”`],
  web_extract: ({ urls, url }) => [`Reading ${site(urls ?? url)}`, `Read ${site(urls ?? url)}`],
  skill_view: () => ["Looking up how this is done", "Looked up how this is done"],
  skill_manage: () => ["Writing down how this is done", "Wrote down how this is done"],
  todo: () => null,
  clarify: () => null,
  skills_list: () => null,
};

export function wordsFor(name: string, args: Args): { doing: string; done: string } | null {
  const words = WORDS[name] ?? (() => [`Using ${name.replaceAll("_", " ")}`, `Used ${name.replaceAll("_", " ")}`] as [string, string]);
  const pair = words(args);
  return pair && { doing: pair[0], done: pair[1] };
}

/** What went wrong with the brain, when nobody closer to it has said it better. */
const PROBLEMS: Record<string, string> = {
  auth: "The brain didn't accept the key. Enter it again under Brain.",
  billing: "The credit for this brain is used up.",
  rate_limit: "The brain is busy. Try again in a while.",
  context_overflow: "This conversation has become too long. Start a new one.",
  model_not_found: "This brain isn't there (anymore). Choose another one under Brain.",
  timeout: "The brain took too long to answer.",
};
export const problemOf = (code: unknown): string => PROBLEMS[String(code)] ?? "The brain had a problem. Try again, or choose another one under Brain.";

const HELPER = {
  running: "A helper is on it", done: "A helper finished", failed: "A helper didn't get to the end", stopped: "A helper was stopped",
  lost: "Switchyard was restarted while a helper was on it",
};
export type HelperState = keyof typeof HELPER;
export const helperStep = (goal: unknown, how: HelperState): string => `${HELPER[how]}: ${short(goal, 80)}`;
/** The job, out of such a line. */
export const goalOf = (line: string): string => line.slice(line.indexOf(": ") + 2);
/** What it did in the assistant's computer. The engine only tells the most important word of it. */
export const helperDid = (tool: string, about: unknown): string | null =>
  wordsFor(tool, { command: about, path: about, query: about, url: about })?.done ?? null;

/** "6 minutes" */
export function lasting(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  return minutes < 1 ? "less than a minute" : minutes === 1 ? "a minute" : `${minutes} minutes`;
}
