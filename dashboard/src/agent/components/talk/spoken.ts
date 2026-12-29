/** From what the assistant writes to what can be said out loud. Numbers, dates, money and most signs the voice reads by itself. */

const SAY: [RegExp, string][] = [
  [/(\d)\s?TB\b/g, "$1 terabytes"], [/(\d)\s?GB\b/g, "$1 gigabytes"], [/(\d)\s?MB\b/g, "$1 megabytes"], [/(\d)\s?[kK]B\b/g, "$1 kilobytes"],
  [/(\d)\s?ms\b/g, "$1 milliseconds"], [/(\d) s\b/g, "$1 seconds"], [/(\d)\s?min\b/g, "$1 minutes"], [/(\d)\s?h\b/g, "$1 hours"],
  [/(?<![\d.,])1 (terabyte|gigabyte|megabyte|kilobyte|millisecond|second|minute|hour)s\b/g, "1 $1"],
  [/\be\.g\.,?/gi, "for example"], [/\bi\.e\.,?/gi, "that is"],
  [/\s*(?:→|->|=>)\s*/g, " to "],
  [/\bn8n\b/gi, "n eight n"], [/\bnginx\b/gi, "engine x"], [/\bPaperless-ngx\b/gi, "Paperless"], [/\bPostgreSQL\b/gi, "Postgres"],
];
const SCREEN = "the link on your screen";

/** A word stays a word. Nobody wants to hear a command spelled out. */
const inline = (code: string): string =>
  /^https?:/i.test(code) ? SCREEN
    : /^[~.]?\//.test(code) ? code.split("/").filter(Boolean).at(-1) ?? ""
      : /\s/.test(code) ? "the command on your screen" : code;

/** Markdown to plain speech. Code and tables stay on the screen. */
export function toSpeech(markdown: string): string {
  let text = markdown
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/^\s*\|.*$/gm, " ")
    .replace(/`+([^`\n]+)`+/g, (_, code: string) => inline(code.trim()))
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\bhttps?:\/\/[^\s)>\]]+[^\s)>\].,;:!?]/g, SCREEN)
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/(?<![\p{L}\p{N}])[*_~]+(?=\S)|(?<=\S)[*_~]+(?![\p{L}\p{N}])/gu, "")
    .replace(/\b(?:version\s+)?v(\d+(?:\.\d+)+)/gi, "version $1")
    .replace(/\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::(\d+))?\b/g, (_, a, b, c, d, port) => `${a} dot ${b} dot ${c} dot ${d}${port ? `, port ${port}` : ""}`)
    .replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, " ");
  for (const [find, say] of SAY) text = text.replace(find, say);
  text = text.split("\n").map((line) => line.trim()).filter(Boolean)
    .map((line) => (/[.!?:;,…]$/.test(line) ? line : `${line}.`)).join(" ");
  return /[\p{L}\p{N}]/u.test(text) ? text.replace(/\s+/g, " ").trim() : "";
}

/** "3.", "e.g.", "a.m." and "Dr." end no sentence. */
const GOES_ON = /(?:^|[\s(])(?:[A-Za-z]|\d+|e\.g|i\.e|[ap]\.m|etc|vs|approx|Mr|Mrs|Ms|Dr|St|No)\.$/;

/**
 * The finished sentences of an answer that is still being written.
 * `used`: how much of it was handed out before. Give the new one back next time.
 */
export function nextSentences(all: string, used: number, finished: boolean): { said: string[]; used: number } {
  const said: string[] = [];
  let from = used;
  const take = (to: number) => {
    const speech = toSpeech(all.slice(from, to));
    if (speech) said.push(speech);
    from = to;
  };
  const ends = /[.!?…]+["'”’)*_]*(?=\s)|\n+/g;
  ends.lastIndex = used;
  for (let end = ends.exec(all); end; end = ends.exec(all)) {
    const piece = all.slice(from, ends.lastIndex);
    if ((piece.match(/```/g)?.length ?? 0) % 2 === 1) continue;      // inside of code: wait until it closes
    if (end[0][0] !== "\n" && GOES_ON.test(piece)) continue;
    take(ends.lastIndex);
  }
  if (finished && from < all.length) take(all.length);
  return { said, used: from };
}
