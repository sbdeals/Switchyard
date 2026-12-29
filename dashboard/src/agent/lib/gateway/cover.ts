/**
 * What an AI must not see of an app's variables, and how it is taken out of a text.
 *
 * The owner's own view of a log goes by the names of the variables (log-secret-policy).
 * For a text that an AI reads it is the other way round: a value is covered unless it is
 * plainly harmless. A covered harmless word costs little, a shown password costs everything.
 */
import { coreOf, createTextRedactor, spelled } from "../error-redaction";
import { isLogSecretValue, isSecretLogKey, urlLogSecrets, wordsOf } from "../log-secret-policy";

export interface Variable {
  name: string;
  value: string;
  /** "secret": typed on a card for secrets, or made by Switchyard. "typed": the owner wrote it. Neither is ever taken for harmless. */
  origin?: "secret" | "typed";
}

const setOf = (words: string) => new Set(words.split(/\s+/));

/** They stand in the log of every other app. Covered everywhere, they would hide more than they protect. */
const USUAL = setOf(`true false yes no on off none null undefined auto default enabled disabled always never all any
  production prod development dev staging testing test demo sandbox local localhost remote public private internal external
  trace debug verbose info notice warn warning error fatal critical silent
  tls ssl starttls smtp http https tcp udp json text plain html file files folder data cache memory storage
  postgres postgresql mysql mariadb mongo mongodb redis sqlite sqlite3 database docker node python server client worker web app api
  admin administrator root user guest owner main master primary login password secret token key name host port path mail email inbox
  start started stop open close new ready version config system service home page common basic simple standard latest stable
  sync async strict static dynamic console repo github gitlab google community free full light dark small large high low normal family
  that this these those with what which when where from into over under before after again back only also here there they them your other another
  first last next more most still already nothing something because have will been were than then else like right wrong done made needs works running`);
const SWITCH = /^(?:true|false|yes|no|on|off|none|null|enabled|disabled|required|optional)$/i;
/** What a number with such a name measures is no secret. */
const MEASURE = setOf(`PORT PORTS LIMIT LIMITS SIZE TIMEOUT TTL UID GID PUID PGID UMASK COUNT WORKERS THREADS CONCURRENCY INTERVAL MS
  SECONDS MINUTES HOURS DAYS WEEKS MONTHS YEAR BYTES KB MB GB MEMORY CPU CPUS CORES AGE EXPIRY EXPIRES EXPIRE EXPIRATION LIFETIME
  DURATION DELAY RETENTION LENGTH WIDTH HEIGHT DEPTH ROUNDS COST RETRIES ATTEMPTS REPLICAS INSTANCES MAX MIN QUOTA THRESHOLD RATE
  WINDOW VERSION REVISION BATCH BUFFER POOL CONNECTIONS SEATS HOPS QUALITY NUMBER TOKENS REQUESTS`);
/** Names of things that everybody may know. */
const PUBLIC = setOf(`NAME TITLE USER USERNAME DB DATABASE SCHEMA HOST HOSTS HOSTNAME HOSTNAMES SERVER DOMAIN DOMAINS SUBDOMAIN URL URLS URI
  ENDPOINT ORIGIN ORIGINS ADDRESS ADDR EMAIL MAIL FROM SENDER REGION ZONE LOCATION BUCKET LANGUAGE LANG LOCALE TZ TIMEZONE CURRENCY MODE LEVEL
  DRIVER ENGINE ADAPTER PROVIDER PROVIDERS TYPE KIND FORMAT THEME STYLE COLOR MODEL TAG IMAGE PATH DIR DIRECTORY ROOT FILE PREFIX SCHEME PROTOCOL
  TRANSPORT BACKEND STORAGE STORE STACK EDITION PLAN PLUGINS PROXIES ISSUER ORG ORGANIZATION PROJECT SERVICE CHANNEL RELEASE COMMAND ARGS
  LABELS GROUP DESCRIPTION MESSAGE FOOTER TEXT VERSION CHARSET COLLATION ALGORITHM HEADER HEADERS`);
/** Beside the names that are secret in a log for the owner, too. */
const SECRET_LAST = setOf("PW PIN PSK CODE SK SID PASSWORT KENNWORT LOGIN DSN LICENSE LICENCE PHRASE USERS OTP COOKIE WEBHOOK");

const FORMS = [
  /^\d{1,6}(?:\.\d+)?\s?(?:ms|s|m|h|d|w|y|b|k|kb|kib|mb|mib|g|gb|gib|t|tb|%|px|sec|min|minutes?|hours?|days?)$/i,
  // Versions, IP addresses, dates, and when something is repeated.
  /^v?\d+(?:\.\d+){1,3}(?::\d{1,5}|\/\d+|[-+.][\w.+~-]+)?$/, /^\d{4}-\d\d-\d\d(?:[T ][\d:.Z+-]+)?$/, /^[\d*,/\-]+(?: [\d*,/\-]+){4,5}$|^@\w+$/,
  // Languages and time zones.
  /^(?:[a-z]{2,3}(?:[-_][A-Z]{2})?|C|POSIX)(?:\.utf-?8)?$/i, /^[A-Z][A-Za-z]+\/[A-Z][\w+/-]+$/,
];
/** In a compose file: it stands for a variable, or for what a command says. */
const LINK = /^\$\{\{?[^{}]*\}?\}$|^\$(?:\$?[A-Z_\d]+|\(.*)$|^\{\{.*\}\}$/;
/** In a variable. A password can begin with a dollar sign, too, so there must be a variable with that name. */
function isLink(value: string, names: ReadonlySet<string>): boolean {
  const name = /^\$\{?(\w+)\}?$/.exec(value)?.[1];
  return name ? names.has(name) : /^\$?\{\{[^{}]*\}\}$/.test(value);
}
const ADDRESS = /^(?:[a-z][a-z\d+.-]*:\/\/)?(?:\*\.|\.)?[a-z\d_](?:[a-z\d_.-]*[a-z\d_])?(?::\d{1,5})?(?:[/?][^\s@]*)?$/i;
const EMAIL = /^(?:[^<>@\s]+(?: [^<>@\s]+)* ?<)?[^\s@<>:]+@[a-z\d.-]+>?$/i;

const lastWord = (name: string): string => wordsOf(name).at(-1)?.toUpperCase() ?? "";

/** Names that have digits between their letters. */
const NAMES_WITH_DIGITS = /utf8mb\d|base\d\d|o?auth2|sha\d+|md5|argon2\w*|ed25519|x25519|go2rtc|n8n|k[38]s|s3|web[23]|ipv[46]|x509|[xh]26[45]|mp[34]|i18n|l10n|v\d+(?=alpha|beta)/gi;
/** Words side by side, each with its own capital letter: imagePullPolicy. */
const JOINED_WORDS = /^(?:[A-Z]{0,5}[a-z]{2,}|[A-Z]{2,5})(?:[A-Z]+[a-z]{1,}|[A-Z]{1,5}$)*$/;
/** How often it goes from letters to digits and back. */
const switches = (run: string): number => run.match(/[A-Za-z](?=\d)|\d(?=[A-Za-z])/g)?.length ?? 0;
const runsOf = (text: string): string[] => text.replace(NAMES_WITH_DIGITS, "_").match(/[A-Za-z\d]{6,}/g) ?? [];

/** Letters and digits in a mix that nobody types by hand: x7k2m9, not postgres16. */
export const looksMadeUp = (text: string): boolean => runsOf(text).some((run) => switches(run) >= 2
  || (run.length >= 24 && !(/[A-Z]/.test(run) && JOINED_WORDS.test(run)))
  || (run.length >= 12 && /[a-z][A-Z]+[a-z]*[A-Z\d]|[A-Z]{2}[a-z]+[A-Z]/.test(run) && !JOINED_WORDS.test(run)));

export const soundsSecret = (name: string): boolean => {
  const last = lastWord(name);
  // AUTH_USER and KEY_PREFIX say with their last word what they are.
  if (PUBLIC.has(last) || MEASURE.has(last)) return /PASS(?:WORD|WD|PHRASE)|SECRET|TOKEN|CREDENTIAL/i.test(name);
  return isSecretLogKey(name) || SECRET_LAST.has(last) || /(?<!BY|COM)PASS$/.test(last);
};

/** What a switch, a number that measures something, a version or a language is set to. */
function isSetting(name: string, value: string): boolean {
  const words = wordsOf(name).map((word) => word.toUpperCase());
  const secret = soundsSecret(name);
  if (/^[+-]?[\d_]+(?:\.\d+)?$/.test(value)) {
    const number = Number(value);
    return MEASURE.has(lastWord(name)) || words.includes("MAX") || words.includes("MIN")
      || (!secret && (value.length <= 3 || words.some((word) => MEASURE.has(word)) || number % 100 === 0 || Number.isInteger(Math.log2(number))));
  }
  if (secret) return SWITCH.test(value) || (MEASURE.has(lastWord(name)) && FORMS[0].test(value));
  return USUAL.has(value.toLowerCase()) || FORMS.some((form) => form.test(value))
    || (/^(?:~|\.{1,2})?(?:\/[\w.@+-]+)+\/?$/.test(value) && !looksMadeUp(value));
}

/** Everybody may know it: an address without a password, a user's name, a plain word that says what kind of thing is used. */
function isPublic(name: string, value: string, known: ReadonlySet<string>): boolean {
  if (known.has(value.toLowerCase()) || value.length <= 3 || EMAIL.test(value)) return true;
  if (/^(?:HOST|HOSTNAME|DOMAIN)$/.test(lastWord(name)) && /^[\w.-]+(?::\d+)?$/.test(value)) return true;
  const parts = value.split(/[,;\s]+/).filter(Boolean);
  if (parts.every((part) => known.has(part.toLowerCase()) || EMAIL.test(part)
    || (/[.:/]/.test(part) && ADDRESS.test(part) && !urlLogSecrets(part).length && !looksMadeUp(part.replace(/^(?:[a-z\d+.-]+:\/\/)?[^/?]*/i, ""))))) return true;
  return PUBLIC.has(lastWord(name)) && !looksMadeUp(value) && !urlLogSecrets(value).length;
}

/** "everywhere": also in the middle of a word. "word": only as a whole word. "beside": only next to the variable's own name. */
type How = "everywhere" | "word" | "beside";

export function howToCover({ name, value, origin }: Variable, told: ReadonlySet<string>, names: ReadonlySet<string> = new Set(), known = told): How | null {
  if (origin !== "secret" && isLink(value, names)) return null;
  const secret = soundsSecret(name);
  if (origin !== "secret" && isSetting(name, value)) return origin ? "beside" : null;
  if (!origin && !secret && isPublic(name, value, known)) return null;
  const plain = value.toLowerCase().replace(/\/$/, "");
  if (value.length <= 3 || USUAL.has(plain) || told.has(plain) || (origin !== "secret" && known.has(plain))) return "beside";
  return value.length < 8 || /^(?:\d+|\p{L}+)$/u.test(value) ? "word" : "everywhere";
}

/** All that a text keeps of the user and the password in an address. Without it, an AI takes the address for one that has none. */
const LOGIN = "***@";
const WITH_LOGIN = /^([a-z][a-z\d+.-]*:\/\/)([^\s:@/]*)(?::([^\s/]+|\S+?))?@/i;

/** The value, and what stands in it: the password in an address, the fields of a JSON, the pairs of "a=b;c=d", the lines of a key. */
function* piecesOf(variable: Variable, depth = 0): Generator<Variable> {
  const { name, origin } = variable;
  const raw = variable.value.trim();
  if (!raw) return;
  // In a compose file, ${NAME:-this} is what counts when NAME isn't set.
  const value = raw.replace(/\$\{\w+:?-([^{}]*)\}/g, "$1");
  const [login, scheme, user, password] = WITH_LOGIN.exec(value) ?? [];
  if (login) {
    // Every text loses what stands before the @ of an address. By itself, the password can still be in it.
    if (origin) for (const left of [LOGIN, ""]) yield { name, value: scheme + left + value.slice(login.length), origin };
    if (password) for (const one of new Set([password, decoded(password)])) if (!/\$\{/.test(one)) yield { name: "PASSWORD", value: one, origin };
    if (user && !/\$\{/.test(user)) yield password && !looksMadeUp(user) ? { name: "USER", value: decoded(user) } : { name: "TOKEN", value: user, origin };
  } else yield { name, value, origin };
  if (depth > 3) return;
  const inside = function* (key: string, part: string): Generator<Variable> {
    // A secret can hold something harmless, too: the kind of a key, the name of a project.
    const plain = origin === "secret" && !soundsSecret(key) && (isSetting(key, part) || isPublic(key, part, new Set()));
    yield* piecesOf({ name: key, value: part, origin: plain ? undefined : origin }, depth + 1);
  };
  for (const part of urlLogSecrets(value)) if (part !== user && part !== decoded(user ?? "")) yield { name: "PASSWORD", value: part, origin };
  if (/^[[{]/.test(value)) {
    try {
      const walk = function* (key: string, node: unknown): Generator<Variable> {
        if (typeof node === "string" || typeof node === "number") yield* inside(key, String(node));
        else if (node && typeof node === "object") for (const [field, child] of Object.entries(node)) yield* walk(Array.isArray(node) ? key : field, child);
      };
      yield* walk(name, JSON.parse(value));
      return;
    } catch { /* Not a JSON after all. */ }
  }
  if (/^\s*[\w. -]+=[^=]*[;\s]\s*[\w. -]+=/.test(value)) {
    // Between semicolons, a password can have a space in it.
    const pairs = value.includes(";") ? /([\w. -]+?)\s*=\s*("[^"]*"|'[^']*'|[^;]*)/g : /([\w.-]+)\s*=\s*("[^"]*"|'[^']*'|\S*)/g;
    for (const [, key, quoted] of value.matchAll(pairs)) yield* inside(key.trim(), quoted.trim().replace(/^(["'])(.*)\1$/, "$2"));
    return;
  }
  const lines = value.split(/\s*[,\r\n]\s*/).filter((line) => line && line !== value);
  for (const line of lines) yield* inside(name, line);
  // A list of people who may sign in: anna:her-password.
  const after = /^[^\s:/]+:(?!\/\/)(\S+)$/.exec(value)?.[1];
  if (after && (origin === "secret" || isPassword(after, variable))) yield { name: "PASSWORD", value: after, origin };
}

/** What stands after a colon. It can also be a port, the version of an image, or a folder. */
const isPassword = (after: string, { name, value, origin }: Variable): boolean => !/^\d{1,5}$/.test(after)
  && (soundsSecret(name) || (origin === "typed" && !isSetting("", after) && !isPublic(name, value.trim(), new Set())));

function decoded(text: string): string {
  try { return decodeURIComponent(text); } catch { return text; }
}

const LONGEST_FILE = 200_000;
/** YAML needs a space or a quote after the colon: "data:/var/lib" is a folder. */
const ASSIGNMENT = /^\s*(?:-\s+)?(?:export\s+)?["']?([\w./-]+)["']?\s*(?:=\s*|:(?=["'])|:\s+)(\S.*)$/;
const OPTION = /(?:--?|(?<![\w-])(?=requirepass|masterauth))([a-z][\w.-]*)(?:=|\s+)("[^"]*"|'[^']*'|[^\s"',\]-][^\s"',\]]*)/gi;
const TOKEN = /[^\s"'`,;:=()[\]{}<>|]{12,}/g;

/**
 * The secrets in a config file, a compose file or a command: "password: x", "--requirepass x", and what looks
 * made up. Most of such a text is harmless, so here a value needs a reason to be covered.
 */
export function* secretsIn(text: string): Generator<Variable> {
  const isSecret = ({ name, value }: Variable) => /[\p{L}\p{N}]{2}/u.test(value) && !LINK.test(value)
    && (/pass|secret|token|credential|masterauth/i.test(name) ? soundsSecret(name) || /requirepass|masterauth/i.test(name) : soundsSecret(name) && looksMadeUp(value));
  let above = "", indent = 0;
  for (const line of text.slice(0, LONGEST_FILE).split(/\r?\n/)) {
    if (!line.trim() || /^\s*(?:#|\/\/|;|["']?image["']?\s*:)/.test(line)) continue;
    const depth = line.search(/\S/), item = /^\s*-\s/.test(line);
    if (depth <= indent && !item) above = "";
    const section = /^\s*(?:-\s+)?["']?([\w./-]+)["']?\s*:\s*[|>[{]?[-+]?\s*$/.exec(line)?.[1];
    if (section) { [above, indent] = [section, depth]; continue; }
    const [, name, rest] = ASSIGNMENT.exec(line) ?? [];
    const value = (rest ?? line.trim().replace(/^-\s+/, "")).replace(/^(["'])(.*?)\1.*$/, "$2").replace(/\s+#.*$|,\s*$/, "");
    if (name || (above && item)) yield* [...piecesOf({ name: name ?? above, value })].filter(isSecret);
    for (const [, key, one] of line.matchAll(OPTION)) yield* [{ name: key, value: one.replace(/^(["'])(.*)\1$/, "$2") }].filter(isSecret);
    for (const [token] of line.replace(/sha256:[\da-f]+/g, "").matchAll(TOKEN)) {
      if (runsOf(token).some((run) => switches(run) >= 3 || run.length >= 24) && looksMadeUp(token) && !isPublic("", token.replace(/^\/\//, ""), new Set())) yield { name: "", value: token, origin: "secret" };
    }
  }
}

/**
 * What the text is. An assistant reads a document to change it and write it back, so only secrets are taken out
 * of one, and a secret that is a plain word or a short number only where it is said to be one.
 */
export type Kind = "program" | "document";

/** A line break or a sign that is written as "\n" or "%3D" ends a word, too. */
const START = String.raw`(?:(?<![\p{L}\p{N}])|(?<=\\[nrt]|%[\dA-Fa-f]{2}))`, END = String.raw`(?![\p{L}\p{N}])`;

function asWord(value: string): RegExp {
  // Four digits are also in a date, a time, an address and a longer number.
  if (/^\d{4,5}$/.test(value)) return RegExp(`${START}(?<!\\d[.:/-])${value}(?![.:/-]\\d)${END}`, "gu");
  if (/^\d+$/.test(value)) return RegExp(`(?<!\\d|\\d\\.)${value}(?!\\d|\\.\\d)`, "g");
  return RegExp(`${/^[\p{L}\p{N}]/u.test(value) ? START : ""}${spelled(value)}${/[\p{L}\p{N}]$/u.test(value) ? END : ""}`, "gu");
}

const PART = 12;
const RUNS = /[A-Za-z\d]{12,}/g;
function* partsOf(run: string): Generator<string> {
  for (let at = 0; at + PART <= run.length; at++) yield run.slice(at, at + PART);
}

/**
 * Twelve signs in a row of a password that was made at random: a command cut the line, or ps did.
 * Fewer of them stay, and so does the plain word that a password begins with. There, *** would say
 * yes to an assistant that tries out one beginning after the other, until it has the rest, too.
 */
const partsOfMade = (values: readonly string[]): Set<string> =>
  new Set(values.flatMap((value) => value.match(RUNS) ?? []).filter(looksMadeUp).flatMap((run) => [...partsOf(run)]).filter(looksMadeUp));

const coverParts = (text: string, parts: ReadonlySet<string>): string => text.replace(RUNS, (run) => {
  for (const part of partsOf(run)) if (parts.has(part)) return "***";
  return run;
});

/** `told`: names that Switchyard itself tells an assistant, such as those of the apps, in small letters. */
export function coverVariables(variables: Iterable<Variable>, told: ReadonlySet<string>): (text: string, kind: Kind) => string {
  const given = [...variables], names = new Set(given.map(({ name }) => name));
  const pieces = given.flatMap((variable) => [...piecesOf(variable)]);
  // Often the password is the same word as the user's name. "user shop" doesn't give it away.
  const known = new Set([...told, ...pieces.filter((piece) => !piece.origin && howToCover(piece, told, names) === null).map(({ value }) => value.toLowerCase())]);
  const sure = new Set<string>(), anywhere = new Set<string>(), words = new Set<string>(), rare = new Set<string>(), spoken = new Set<string>();
  const beside: Beside = new Map();
  for (const piece of pieces) {
    const { name, value, origin } = piece;
    const how = howToCover(piece, told, names, known);
    if (!how) continue;
    const secret = origin === "secret" || soundsSecret(name);
    if (how === "everywhere") anywhere.add(value);
    if (how === "word") words.add(value);
    if (how !== "everywhere" && secret) spoken.add(value);
    if (how === "word" && origin === "secret" && !/^(?:\d+|\p{L}+)$/u.test(value)) rare.add(value);
    if (how !== "beside" && ((isSecretLogKey(name) && isLogSecretValue(value)) || (value.length >= 6 && (origin === "secret" ? !/^\p{L}+$/u.test(value) : value.length >= 8 && looksMadeUp(value))))) sure.add(value);
    const seen = beside.get(name) ?? { values: new Set(), whatever: false, secret: false };
    seen.values.add(value);
    if (secret) seen.secret = true;
    // What it was set to before is still in the log.
    if (secret || (how !== "beside" && name.includes("_"))) seen.whatever = true;
    beside.set(name, seen);
  }
  const surely = [...sure], parts = partsOfMade(surely);
  const inDocument = createTextRedactor(surely, "", LOGIN);
  const inProgram = createTextRedactor([...surely, ...anywhere], "", LOGIN);
  const patterns = [...words].sort((a, b) => b.length - a.length).map((value) => ({ value, core: coreOf(value), pattern: asWord(value) }));
  return (text, kind) => {
    let clean = kind === "document" ? inDocument(text) : inProgram(text);
    for (const { value, core, pattern } of patterns) if ((kind === "program" || rare.has(value)) && clean.includes(core)) clean = clean.replace(pattern, "***");
    clean = besideNames(coverParts(clean, parts), beside, kind);
    const near = [...spoken].filter((value) => clean.includes(coreOf(value))).map(spelled).join("|");
    return near ? clean.replace(RegExp(`(?<=(?:pass(?:word|phrase|wd)?|pw|pwd|pin|code|secret|token|key|login)["'\`]?\\s{0,3}(?:[:=]|=>|is|to)?\\s{0,3}["'\`(]?)(?:${near})${END}`, "giu"), "***") : clean;
  };
}

/** What a program says about a variable that is missing or wrong: "DB_PASSWORD is not set". Whoever looks for the cause needs that. */
const COMPLAINT = /^\W*(?:(?:undefined|null|nil|none|true|false|missing|required|optional|empty|blank|unset|set|not|no|invalid|unbound|unknown|parameter|too|must|should|has|expected|string|field|variable|it|an?|the|cannot)\W*)?$|^\$\{\w+\}$/i;

/** By the name of a variable: its values, whether any other value is covered beside it, and whether it is a secret. */
type Beside = Map<string, { values: Set<string>; whatever: boolean; secret: boolean }>;

/** NAME=value, "NAME":"value", NAME is value. */
function besideNames(text: string, names: Beside, kind: Kind): string {
  let clean = "", done = 0;
  for (const { 0: name, index } of text.matchAll(/[A-Za-z_][\w.-]*/g)) {
    const known = names.get(name);
    if (!known || index < done || (kind === "document" && !known.secret)) continue;
    const [gap, sign] = /^\\?["'`]?\s{0,3}(=>?|:|->|is\b|)\s{0,3}\\?["'`]?/.exec(text.slice(index + name.length, index + name.length + 20))!;
    if (!gap) continue;
    const from = index + name.length + gap.length;
    const rest = text.slice(from, from + 2_000);
    const value = [...known.values].filter((one) => rest.startsWith(one) && !/^[\p{L}\p{N}]/u.test(rest.slice(one.length))).sort((a, b) => b.length - a.length)[0]
      ?? (kind === "program" && known.whatever && (sign === "=" || (sign && /[_a-z][A-Z_]/.test(name))) ? /^[^\s"'`,;\\]+/.exec(rest)?.[0] : undefined);
    if (!value || (!known.values.has(value) && COMPLAINT.test(value))) continue;
    clean += `${text.slice(done, from)}***`;
    done = from + value.length;
  }
  return clean + text.slice(done);
}
