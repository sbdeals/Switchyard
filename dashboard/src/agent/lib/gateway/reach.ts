/**
 * What the file of a stack reaches for outside its own box, in words for the
 * owner's card. Only what is known to stay inside passes without a word: Docker
 * keeps learning new ways out, and one that isn't known here gets a line, too.
 */
import "server-only";
import { posix } from "node:path";
import { CORE_SCHEMA, load, Type, types } from "js-yaml";
import { onTheInternet } from "../auto-domains";
import { Refusal } from "../core/route";
import { SHARED_NETWORK } from "../walls/names";

export type Fields = Record<string, unknown>;
const isRecord = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
export const fieldsOf = (value: unknown): Fields => (isRecord(value) ? value : {});
export const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]);
/** Lists of names can also be written as `name: more about it`. */
export const namesIn = (value: unknown): string[] => (isRecord(value) ? Object.keys(value) : listOf(value).map((one) => String(one).split("=")[0]));

/** On one line, without signs that nobody sees, and short enough for a card. */
const shown = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value) ?? "").replace(/\p{C}+/gu, " ").trim().slice(0, 90);
/** Compose only fills it in when it starts, and by then it can be anything. */
export const isOpen = (value: unknown): boolean => (JSON.stringify(value) ?? "").replaceAll("$$", "").includes("$");
const words = (text: string) => new Set(text.split(" "));

const INSIDE = words("attach blkio_config command cpu_count cpu_percent cpu_period cpu_quota cpu_shares cpus cpuset cap_drop configs depends_on develop dns dns_opt dns_search domainname entrypoint "
  + "environment expose extra_hosts group_add healthcheck image init isolation links mem_limit mem_reservation mem_swappiness memswap_limit pids_limit platform profiles pull_policy read_only "
  + "restart scale secrets shm_size stdin_open stop_grace_period stop_signal storage_opt sysctls tmpfs tty ulimits user working_dir");
const INSIDE_BUILD = words("context dockerfile dockerfile_inline args target labels no_cache pull shm_size platforms");
const INSIDE_DEPLOY = words("endpoint_mode labels mode placement replicas resources restart_policy rollback_config update_config");
const INSIDE_NETWORK = words("name external driver internal attachable labels enable_ipv4 enable_ipv6");
/** Docker gives these to every program anyway. A careful file takes all away first and gives some back. */
const USUAL_RIGHTS = words("AUDIT_WRITE CHOWN DAC_OVERRIDE FOWNER FSETID KILL MKNOD NET_BIND_SERVICE NET_RAW SETFCAP SETGID SETPCAP SETUID SYS_CHROOT");

/** Whole numbers the way Compose reads them: 010 is eight, and 1_000 is a thousand. */
const WHOLE = new Type("tag:yaml.org,2002:int", {
  kind: "scalar",
  resolve: (text) => /^[-+]?(0b[01_]+|0x[\da-f_]+|0o?[0-7_]*|[1-9][\d_]*)$/i.test(text ?? ""),
  construct: (text) => (text.startsWith("-") ? -1 : 1) * Number(text.replace(/^[-+]|_/g, "").replace(/^0(?=[0-7])/, "0o")),
});
/** Docker also reads text that is written in other ways, like !!binary, and would find in it what nobody here has seen. */
const PLAIN = CORE_SCHEMA.extend({ implicit: [types.merge, WHOLE] });

export function read(text: string): Fields {
  try {
    return fieldsOf(load(text, { schema: PLAIN }));
  } catch (error) {
    const { reason, mark } = error as { reason?: string; mark?: { line: number } };
    throw new Refusal(`The compose file isn't plain YAML${reason ? `: ${reason}${mark ? ` (line ${mark.line + 1})` : ""}` : ""}.`);
  }
}

const may = (who: string, what: string) => `${who} uses “${what}”, which may reach outside its own box`;
const unknown = (who: string, fields: Fields, known: ReadonlySet<string>, before = "") =>
  Object.keys(fields).filter((key) => !known.has(key) && !key.startsWith("x-")).map((key) => may(who, `${before}${shown(key)}`));

/** In the folder that Dokploy makes for this stack alone: beside its file, or in `files` next to that. */
function isOwnPlace(path: string): boolean {
  const place = posix.normalize(path);
  return !isOpen(path) && (/^\.\.\/files(\/|$)/.test(place) || !/^([/~]|\.\.|[a-z]:[\\/])/i.test(place));
}
/** Whoever sees this folder also sees the socket in it, or all that Docker has saved. */
const holdsDocker = (path: string): boolean => /^\/+$|^\/(var|run|var\/run|var\/lib)$|docker\.sock$|^\/var\/lib\/docker(\/|$)/.test(posix.normalize(path).replace(/(.)\/+$/, "$1"));
const DOCKER = "gets full control over Docker, and with it over this computer";
const COMPUTER = "gets full control over this computer";

const folder = (who: string, from: string, readOnly: boolean): string[] =>
  isOwnPlace(from) ? [] : [holdsDocker(from) ? `${who} ${DOCKER}` : `${who} can read ${readOnly ? "" : "and change "}the folder ${shown(from)}`];

/** Split Compose short syntax once, skipping colons in drive letters, IPv6 addresses and variable defaults. */
function shortFields(text: string, kind: "volume" | "port"): string[] {
  const parts: string[] = [];
  let start = 0, depth = 0;
  let address = false;
  for (let i = kind === "volume" && /^[a-z]:[\\/]/i.test(text) ? 2 : 0; i < text.length; i++) {
    const c = text[i];
    if (c === "$" && text[i + 1] === "$") i++;
    else if (c === "$" && text[i + 1] === "{") { depth++; i++; }
    else if (c === "}" && depth) depth--;
    else if (depth) continue;
    else if (kind === "port" && c === "[") address = true;
    else if (c === "]") address = false;
    else if (c === ":" && !address) {
      parts.push(text.slice(start, i));
      start = i + 1;
      if (kind === "volume") break;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** What a part sees of this computer. Null: it is storage that Docker looks after. */
function bindOf(entry: unknown): { from: string; readOnly: boolean } | null {
  if (isRecord(entry)) return entry.type === "bind" ? { from: String(entry.source ?? "$"), readOnly: entry.read_only === true } : null;
  const [from, rest] = shortFields(String(entry), "volume");
  return /^([./~$]|[a-z]:[\\/])/i.test(from) && rest ? { from, readOnly: /(^|[:,])ro(,|$)/.test(rest) } : null;
}

function volume(who: string, entry: unknown): string[] {
  const bind = bindOf(entry);
  if (bind) return folder(who, bind.from, bind.readOnly);
  const { type, source } = isRecord(entry) ? entry : { type: "volume", source: String(entry).split(":")[0] };
  return ["volume", "tmpfs", "image"].includes(String(type)) && !isOpen(source) ? [] : [may(who, `volumes: ${shown(isRecord(entry) ? type : entry)}`)];
}

const tidy = (path: string): string => posix.normalize(path).replace(/(.)\/+$/, "$1");
const filesIn = (value: unknown): string[] => listOf(value).map((one) => String(isRecord(one) ? one.path : one));
const placesIn = (build: unknown): string[] => {
  const { context = ".", dockerfile = "Dockerfile" } = isRecord(build) ? build : { context: build };
  return build === undefined || build === null || /^(https?|git|ssh):\/\//i.test(String(context)) ? [] : [String(context), posix.join(String(context), String(dockerfile))];
};

/**
 * Whoever can write into a folder can put a link there, and Docker follows it to
 * any place on this computer when the next part asks for something in that folder.
 */
function links(services: readonly (readonly [string, Fields])[], file: Fields): string[] {
  const binds = services.flatMap(([name, spec]) => listOf(spec.volumes).flatMap((entry) => bindOf(entry) ?? []).map((bind) => ({ ...bind, name })));
  const used = [
    ...binds.map(({ from }) => from), ...services.flatMap(([, spec]) => [...filesIn(spec.env_file), ...placesIn(spec.build)]),
    ...[file.configs, file.secrets].flatMap((all) => Object.values(fieldsOf(all)).flatMap((one) => filesIn(fieldsOf(one).file))),
  ].filter(isOwnPlace).map(tidy);
  return binds.filter(({ from, readOnly }) => !readOnly && isOwnPlace(from)).flatMap(({ name, from }) => {
    const place = tidy(from);
    const inside = used.filter((path) => path !== place && (place === "." ? !path.startsWith("..") : path.startsWith(`${place}/`)));
    return [
      ...(/^(\.|docker-compose\.yml)$/.test(place) ? [`${shown(name)} can change its own compose file, and with it what it may do`] : []),
      ...inside.map((path) => `${shown(name)} can make ${shown(path)} lead to any other place on this computer`),
    ];
  });
}

/** Which port of this computer, and at which of its addresses. */
function doorOf(entry: unknown, fill = (text: string) => text): { port: string; at: string } {
  if (isRecord(entry)) return { port: fill(String(entry.published ?? "")), at: String(entry.host_ip ?? "") };
  const parts = shortFields(fill(String(entry)).replace(/\/\w+$/, ""), "port");
  return { port: parts.at(-2) ?? "", at: (parts.at(-3) ?? "").replace(/^\[|\]$/g, "") };
}

function port(who: string, entry: unknown): string {
  const { port: number, at } = doorOf(entry);
  const far = /^(127\.|::1$|localhost$)/.test(at) ? "" : `, also to ${onTheInternet() ? "the internet" : "the network it is in"}`;
  return `${number ? `Port ${shown(number)}` : "A port"} of this computer opens for ${who}${far}`;
}

/** What Compose makes of $NAME, ${NAME}, ${NAME:-something}, ${NAME:+something} and ${NAME:?words}, from the inside out. */
function filled(text: string, values: Readonly<Record<string, string>>): string {
  // A value can hold more of them, and lead in circles.
  for (let left = 20; left && text.includes("$") && text.length < 1_000; left--) {
    text = text.replace(/\$(?:(\w+)|\{(\w+)(?:(:?)([-+?])([^${}]*))?\})/g, (_, short: string, long: string, colon: string, sign: string, other: string) => {
      const name = short ?? long, value = Object.hasOwn(values, name) ? values[name] : undefined;
      const isThere = colon ? Boolean(value) : value !== undefined;
      if (sign === "+") return isThere ? other : "";
      return sign === "-" && !isThere ? other : value ?? "";
    });
  }
  return text;
}

/**
 * The first of our own ports that a stack asks for, or may ask for: Compose reads
 * more than we do. The addresses of a computer each have their own ports: at [::1],
 * it could show a sign-in page like ours.
 */
export function ownPort(text: string | null, own: readonly number[], values: Readonly<Record<string, string>> = {}): number | null {
  let file: Fields = {};
  try { file = read(text ?? ""); } catch { /* Whoever asks says that it can't be read. */ }
  const asked = Object.values(fieldsOf(file.services)).flatMap((spec) => listOf(fieldsOf(spec).ports))
    .map((entry) => doorOf(entry, (written) => filled(written, values)).port);
  return own.find((one) => asked.some((port) => {
    const [from, to = from] = port.split("-").map(Number);
    return port.includes("$") || (from > 0 && from <= one && one <= to);
  })) ?? null;
}

const labels = (who: string, value: unknown): string[] => namesIn(value).flatMap((name) =>
  /^traefik\./i.test(name) || isOpen(name) ? [`${who} sets its own address at the router, and can take over the address of another app`] : /^com\.docker\./i.test(name) ? [may(who, `labels: ${shown(name)}`)] : []);

const files = (paths: unknown): string[] => filesIn(paths).filter((path) => !isOwnPlace(path)).map((path) => `It reads the file ${shown(path)} of this computer`);
const only = (who: string, key: string, value: unknown, fine: RegExp): string[] => (value === undefined || value === null || fine.test(String(value)) ? [] : [value === "host" ? `${who} sees what runs on this computer` : may(who, `${key}: ${shown(value)}`)]);

/** What needs a closer look than its name. Each says what the owner should read. */
const LOOK: Record<string, (value: unknown, who: string, spec: Fields) => string[]> = {
  ports: (value, who) => listOf(value).map((entry) => port(who, entry)),
  volumes: (value, who) => listOf(value).flatMap((entry) => volume(who, entry)),
  volumes_from: (value, who) => listOf(value).filter((from) => /^container:/.test(String(from)) || isOpen(from)).map((from) => `${who} reads and changes everything that ${shown(String(from).split(":")[1] ?? from)} has saved`),
  privileged: (value, who) => (value === false ? [] : [`${who} ${COMPUTER}`]),
  use_api_socket: (value, who) => (value === false ? [] : [`${who} ${DOCKER}`]),
  network_mode: (value, who) => {
    const mode = String(value ?? "none");
    if (/^(none$|service:)/.test(mode)) return [];
    if (mode === "host") return [`${who} uses this computer's own network`];
    if (/^container:/.test(mode)) return [`${who} uses the network of ${shown(mode.slice(10))} and reaches everything that it reaches`];
    return [`It joins the network ${shown(mode)} and reaches what else is in there`];
  },
  pid: (value, who) => only(who, "pid", value, /^service:/),
  ipc: (value, who) => only(who, "ipc", value, /^(none|private|shareable|service:.*)$/),
  uts: (value, who) => only(who, "uts", value, /^$/),
  userns_mode: (value, who) => only(who, "userns_mode", value, /^$/),
  cgroup: (value, who) => only(who, "cgroup", value, /^private$/),
  ...Object.fromEntries(["container_name", "hostname"].map((key) => [key, (value: unknown, who: string) => (isOpen(value) ? [may(who, `${key}: ${shown(value)}`)] : [])])),
  cap_add: (value, who) => {
    const extra = listOf(value).map((right) => String(right).toUpperCase().replace(/^CAP_/, "")).filter((right) => !USUAL_RIGHTS.has(right));
    return extra.length ? [`${who} gets extra rights (${shown(extra.join(", "))})`] : [];
  },
  security_opt: (value, who) => (listOf(value).every((one) => /^no-new-privileges([:=]true)?$/.test(String(one))) ? [] : [`${who} switches off a part of its protection`]),
  devices: (value, who) => {
    const names = listOf(value).map((device) => (isRecord(device) ? String(device.source) : String(device).split(":")[0]));
    return names.length ? [`${who} uses devices of this computer (${shown(names.join(", "))})`] : [];
  },
  gpus: (_, who) => [`${who} uses the graphics card of this computer`],
  env_file: (value) => files(value),
  labels: (value, who) => labels(who, value),
  // The program that writes the log away runs outside of the box, so it reaches what the box doesn't.
  logging: (value, who) => { const driver = String(fieldsOf(value).driver ?? "local"); return /^(json-file|local|none|journald)$/.test(driver) ? [] : [may(who, `logging: ${shown(driver)}`)]; },
  networks: (value, who) => Object.values(fieldsOf(value)).flatMap((options) => [
    ...unknown(who, fieldsOf(options), words("aliases priority gw_priority"), "networks."), ...listOf(fieldsOf(options).aliases).filter(isOpen).map((alias) => may(who, `aliases: ${shown(alias)}`)),
  ]),
  deploy: (value, who) => {
    const deploy = fieldsOf(value);
    const { devices, generic_resources: more } = fieldsOf(fieldsOf(deploy.resources).reservations);
    return [...unknown(who, deploy, INSIDE_DEPLOY, "deploy."), ...labels(who, deploy.labels), ...(listOf(devices).length || listOf(more).length ? [`${who} uses the graphics card of this computer`] : [])];
  },
  build: (value, who, { image }) => {
    const build = isRecord(value) ? value : {};
    return [
      ...placesIn(value).filter((place) => !isOwnPlace(place)).slice(0, 1).map((place) => `${who} is built from the folder ${shown(place)} of this computer`),
      ...unknown(who, build, INSIDE_BUILD, "build."), ...labels(who, build.labels),
      ...(image ? [`${who} is built here and then takes the place of ${shown(image)} on this computer`] : []),
    ];
  },
  ...Object.fromEntries(["post_start", "pre_stop"].map((key) => [key, (value: unknown, who: string) => (listOf(value).some((hook) => (fieldsOf(hook).privileged ?? false) !== false) ? [`${who} ${COMPUTER}`] : [])])),
};

/** What something at the end of the file is called outside of it. Null: it belongs to this stack alone. */
export const outsideName = (key: string, value: unknown): string | null => {
  const { name, external } = fieldsOf(value);
  return name !== undefined ? String(name) : external ? String(fieldsOf(external).name ?? key) : null;
};

const variablesIn = (value: unknown): string[] => [...(JSON.stringify(value) ?? "").matchAll(/\$\{?([a-z_]\w*)/gi)].map(([, name]) => name);

/**
 * What these variables decide beyond what a program is told: "“ports” of web".
 * The owner said OK to a file, and a new value could make something else of it.
 */
export function decidedBy(text: string | null, changed: readonly string[], values: Readonly<Record<string, string>> = {}): string[] {
  const names = new Set(changed);
  // One can be made of others.
  for (let before = 0; before !== names.size;) {
    before = names.size;
    for (const [name, value] of Object.entries(values)) if (variablesIn(value).some((inside) => names.has(inside))) names.add(name);
  }
  const decides = (value: unknown) => variablesIn(value).some((name) => names.has(name));
  let file: Fields = {};
  try { file = read(text ?? ""); } catch { /* It stays empty. */ }
  if (!Object.keys(fieldsOf(file.services)).length) return ["what its file, which I can't see, says"];
  return [
    ...Object.entries(fieldsOf(file.services)).flatMap(([name, spec]) =>
      Object.entries(fieldsOf(spec)).filter(([key, value]) => !INSIDE.has(key) && !key.startsWith("x-") && decides(value)).map(([key]) => `“${shown(key)}” of ${shown(name)}`)),
    ...["networks", "volumes", "configs", "secrets"].filter((key) => decides(file[key])).map((key) => `“${key}”`),
  ];
}

export interface Reaches {
  images: string[];
  /** For the card. Empty: it keeps to itself. */
  doors: string[];
  /** People get in without an address: through a port of this computer. */
  opens: boolean;
}

/** `others`: networks that exist already. */
export function reachesOf(text: string, others: readonly string[] = []): Reaches {
  const file = read(text);
  const services = Object.entries(fieldsOf(file.services)).map(([name, spec]) => [name, fieldsOf(spec)] as const);
  if (!services.length) throw new Refusal("The compose file has no services.");
  if ("include" in file || services.some(([, spec]) => "extends" in spec || "provider" in spec)) throw new Refusal("Put everything into one compose file: include, extends and provider don't work here.");

  const doors: string[] = unknown("It", file, words("services volumes networks configs secrets version name"));
  for (const [name, spec] of services) {
    const who = shown(name);
    for (const [key, value] of Object.entries(spec)) doors.push(...(Object.hasOwn(LOOK, key) ? LOOK[key](value, who, spec) : unknown(who, { [key]: value }, INSIDE)));
  }
  doors.push(...links(services, file));
  for (const [key, value] of Object.entries(fieldsOf(file.networks))) {
    const name = outsideName(key, value);
    const { driver = "bridge", external } = fieldsOf(value);
    // The shared one is where Switchyard puts an app with an address anyway, unless its project has a wall.
    if (name && (external || others.includes(name) || isOpen(name)) && name !== SHARED_NETWORK) doors.push(`It joins the network ${shown(name)} and reaches what else is in there`);
    if (driver !== "bridge" && driver !== "overlay") doors.push(may(`The network ${shown(key)}`, `driver: ${shown(driver)}`));
    doors.push(...unknown(`The network ${shown(key)}`, fieldsOf(value), INSIDE_NETWORK), ...labels(`The network ${shown(key)}`, fieldsOf(value).labels));
  }
  for (const [key, value] of Object.entries(fieldsOf(file.volumes))) {
    const name = outsideName(key, value);
    const { driver = "local", driver_opts: options } = fieldsOf(value);
    if (name) doors.push(`It reads and changes the storage ${shown(name)}, and what others have saved there`);
    if (fieldsOf(options).device) doors.push(`The storage ${shown(key)} is the folder ${shown(String(fieldsOf(options).device))} of this computer`);
    else if (driver !== "local") doors.push(may(`The storage ${shown(key)}`, `driver: ${shown(driver)}`));
    doors.push(...unknown(`The storage ${shown(key)}`, fieldsOf(value), words(`name external driver labels${fieldsOf(options).device ? " driver_opts" : ""}`)), ...labels(`The storage ${shown(key)}`, fieldsOf(value).labels));
  }
  for (const [kind, all] of [["file", file.configs], ["secret", file.secrets]] as const) {
    for (const [key, value] of Object.entries(fieldsOf(all))) {
      const { file: path, external } = fieldsOf(value);
      if (path !== undefined) doors.push(...files(path));
      if (external) doors.push(`It reads the ${kind} ${shown(outsideName(key, value))}, which belongs to something else`);
      doors.push(...unknown(`The ${kind} ${shown(key)}`, fieldsOf(value), words("name content environment file external labels")));
    }
  }
  return {
    images: [...new Set(services.map(([name, { image }]) => (typeof image === "string" ? image : `${shown(name)} (built from its code)`)))], doors: [...new Set(doors)],
    opens: services.some(([, { ports, network_mode: network }]) => listOf(ports).length > 0 || network === "host"),
  };
}
