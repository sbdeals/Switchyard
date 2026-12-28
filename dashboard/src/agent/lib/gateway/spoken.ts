/**
 * Passwords that an app makes up and writes into its own log: "generated password: x7Kq…".
 * Nobody but the log knows them, so only the words around them can tell.
 * Only for what an AI reads. The owner has to find such a password on the app's page.
 */
import { looksMadeUp } from "./cover";

/** Each case by itself instead of ignoring it: in rootPassword the capital letter begins the word, in bypass nothing does. */
const cases = (word: string) => `(?:${word}|${word[0].toUpperCase()}${word.slice(1)}|${word.toUpperCase()})`;
const either = (words: string) => `(?:${words.split(" ").map(cases).join("|")})`;
const PASSWORD = either("password passwd passphrase passcode passwort kennwort pass pwd pw requirepass masterauth");
const NOUN = `(?:${PASSWORD}|(?<!(?:[Uu]nexpected|[Ii]llegal) )${either("token secret credentials credential mnemonic otp pin")}`
  + `|${either("api access secret private encryption master license setup recovery activation signing session unseal root")}[ _-]?${cases("key")}`
  + `|${either("setup pairing activation verification access unlock invite invitation recovery security backup confirmation registration login door time")}[ _-]?${cases("code")}`
  + `|${either("seed recovery secret backup")}[ _-]?${cases("phrase")})`;
const NAMED = `(?:(?<![A-Za-z])|(?<=[a-z\\d])(?=[A-Z][a-z]))${NOUN}(?:[ _-]?[Hh]ash)?\\d{0,2}(?![A-Za-z\\d])(?:\\\\?["'\`\\])])?`;
/** In quotes, or up to the next space. "password=x,user=y" are two things. */
const VALUE = `\\\\"(?:(?!\\\\")[^\\n])*\\\\"|"(?:[^"\\\\\\n]|\\\\.)*"|'[^'\\n]*'|\`[^\`\\n]*\`|(?:(?![,;&]\\s?["']?[\\w.-]+["']?\\s?[=:])\\S)+`;

/** What stands after "password is", when it is not the password. */
const NOT_IT = new RegExp(`^(?:[*•._-]+|x{3,}|\\W+|\\$\\{\\w+\\}|\\d{1,3}|(?:not|no|too|must|should|may|can|for|the|an?|to|from|in|on|of|and|or|if|is|are|was|has|with|without|by|at|as|it|this|that|your|yes|ok|true|false
  |null|nil|none|undefined|unknown|empty|blank|unset|set|missing|required|optional|mandatory|invalid|valid|incorrect|correct|wrong|weak|short|long|expired|revoked|malformed|expected|unexpected
  |string|number|boolean|object|array|text|bytes?|default|plain|using|bearer|basic|jwt|error|failed|failure|success|found|file|env|environment|variable|\\w+(?:ed|ing|able|ible|ally|tory)
  |(?:must|should|cannot|can't) .+|.+ (?:required|empty|missing|invalid|characters))\\W*)$`.replace(/\s*\n\s*/g, ""), "i");
/** A name in a program: process.env.DB_PASSWORD, jwt.sign(user). */
const CODE = /^(?:[A-Za-z_$][\w$]*\??\.)+[A-Za-z_$][\w$]*(?:\(.*)?$|^[A-Za-z_$][\w$]*\(/;
const FILE = /^(?:~|\.{0,2})?(?:\/[\w.@+-]+)+$/;
const KNOWN_KINDS = /^(?:argon2\w*|(?:sha|hs|rs|es|aes|md|ed|x)-?\d+\w*|utf-?\d+|https?\/[\d.]+|oauth2?|ipv\d|v?\d+(?:\.\d+)+\S*|\d+(?:ms|s|m|h|kb|mb|gb)|[a-z][a-z\d+.-]*:\/\/.*)$/i;

/** Without the quotes and the full stop around it. */
const bare = (value: string) => value.replace(/^\\?["'`(<[]+|\\?["'`)>\].,;:!]+$/g, "");
const isProse = (after: string) => /^ +[a-z]+(?![\w.-]*["']?\s?[=:])/.test(after);
/** Not "duration=12ms". Made by a machine: letters and digits together, capital letters in the middle, or groups of digits. */
const isMade = (value: string) => !KNOWN_KINDS.test(value) && !/^[\w.-]+=/.test(value) && (looksMadeUp(value) || (!FILE.test(value) && !CODE.test(value) && !NOT_IT.test(value) && (
  (value.length >= 5 && /\d/.test(value) && /[A-Za-z]/.test(value)) || (value.length >= 8 && /[a-z][A-Z]+[a-z]*[A-Z]|[A-Z]{2}[a-z]+[A-Z]/.test(value)) || /^\d{3,4}(?:[- ]?\d{2,4}){1,3}$/.test(value))));

/** `before`: the words that lead to it. `after`: what comes next in the line. */
type Rule = [pattern: RegExp, isIt: (value: string, before: string, after: string) => boolean];
const RULES: Rule[] = [
  // passphrase: some words in a row
  [new RegExp(`(${NAMED}(?<=phrase|mnemonic)(?:\\s+is)?\\s{0,3}[:=]?\\s+)([a-z]+(?: [a-z]+){2,})`, "gi"), (value) => !/^(?:is|not|for|to|and|or|of|in|the|an?|was|has|must|required|missing)\b/i.test(value)],
  // credentials: anna / x
  [new RegExp(`(\\b[Cc]redentials?\\s{0,3}[:=]\\s{0,3})(\\S+ ?/ ?\\S+)`, "g"), (value) => !FILE.test(value)],
  // password: x, "token":"x", secret=x
  [new RegExp(`(${NAMED}\\s{0,9}(?:=>|->|[:=]{1,2})\\s{0,9})(${VALUE})`, "g"),
    (value, _, after) => looksMadeUp(value) || (!NOT_IT.test(value) && !CODE.test(value) && !FILE.test(value) && !(/^[a-z]+$/.test(value) && isProse(after)))],
  // The password is x
  [new RegExp(`(${NAMED}\\s+(?:is|was|set to|changed to)(?: now)?:?\\s+)(${VALUE})`, "g"),
    (value, _, after) => isMade(value) || (!NOT_IT.test(value) && /^\s*(?:$|\n)/.test(after))],
  // password 'x'
  [new RegExp(`(${NAMED}\\s+)("[^"\\s]{4,}"|'[^'\\s]{4,}'|\`[^\`\\s]{4,}\`)`, "g"), (value) => !NOT_IT.test(value) && !/^[A-Z][A-Z\d_]+$/.test(value)],
  // --password x
  [new RegExp(`((?:\\b${either("requirepass masterauth")}|--?(?:[a-z\\d]+-)*(?:${PASSWORD}|token|secret|api-?key))[ \\t]+)(${VALUE})`, "g"), (value) => !value.startsWith("-") && !NOT_IT.test(value)],
  // setup code 123-45-678
  [new RegExp(`((?<![\\w/.-])${NAMED}[ \\t]+)(${VALUE})`, "g"), (value, before) => isMade(value) || (/^\d{4,10}$/.test(value) && /(?:pin|code)\s+$/i.test(before))],
  // A temporary password is provided for this session: x
  [new RegExp(`(${NAMED}[^\\n:=]{1,90}(?::| is)[ \\t]+)(${VALUE})`, "g"), isMade],
  // Please use the following password to proceed: (and it stands in the next line)
  [new RegExp(`(${NAMED}[^\\n]{0,120}:[ \\t]*\\n(?:[ \\t]*\\n)?[ \\t]*)(${VALUE})(?=[ \\t]*(?:\\n|$))`, "g"), isMade],
];

/** They need no word beside them: a signed token, the keys of well-known services, the setup code of a lamp or a bridge. */
const KNOWN_LOOKS = /\b(?:eyJ[\w-]{10,}\.[\w-]{10,}(?:\.[\w-]*)?|[spr]k[-_](?:live|test|proj|ant)[-_][\w-]{10,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{15,}|xox[abeprs]-[\w-]{10,}|hvs\.[\w-]{15,}|AKIA[A-Z\d]{16}\b)|(?<![\w.-])\d{3}-\d{2}-\d{3}(?![\w-]|\.\d)/g;

export function coverSpoken(text: string): string {
  let clean = text.replace(KNOWN_LOOKS, "***");
  for (const [pattern, isIt] of RULES) {
    clean = clean.replace(pattern, (all: string, before: string, value: string, at: number, whole: string) => {
      const inner = bare(value);
      return inner && isIt(inner, before, whole.slice(at + all.length, at + all.length + 80)) ? before + value.replace(inner, () => "***") : all;
    });
  }
  return clean;
}
