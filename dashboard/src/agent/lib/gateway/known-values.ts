/** Every value that Switchyard knows from the settings of the apps and of their containers. None of them is for an AI. */
import "server-only";
import { DEFAULT_SCHEMA, load } from "js-yaml";
import { appUrl } from "../app-url";
import { serviceLogSecrets, storedRecord } from "../deployment-log-secrets";
import type { Service } from "../dokploy";
import { environmentEntries, storedEntries } from "../log-secret-policy";
import { parseEnvironment } from "../validation";
import { docker, within } from "../watch/docker";
import { secretsIn, soundsSecret, type Variable } from "./cover";
import type { OriginOf } from "./typed";

/** What publish_page writes is for everybody. */
const PAGES = "/usr/share/nginx/html/";

const fieldsOf = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});

/** Dokploy's own fields: the password of a database, of a registry, of the door in front of an app. */
function* secretFields(record: unknown, depth = 0): Generator<Variable> {
  for (const [name, value] of Object.entries(record ?? {})) {
    if (typeof value === "string") { if (value && soundsSecret(name)) yield { name, value, origin: "secret" }; }
    else if (value && typeof value === "object" && depth < 4) yield* secretFields(value, depth + 1);
  }
}

function composeOf(service: Service): Record<string, unknown> {
  try {
    return service.kind === "compose" && service.composeFile ? fieldsOf(load(service.composeFile, { schema: DEFAULT_SCHEMA })) : {};
  } catch {
    return {}; // Its lines are still read one by one.
  }
}

/** The variables that stand in the compose file itself: "NAME: value", or a list of "NAME=value". */
function* inlineVariables(compose: Record<string, unknown>): Generator<Variable> {
  for (const part of Object.values(fieldsOf(compose.services)).map(fieldsOf)) {
    for (const all of [part.environment, fieldsOf(part.build).args]) {
      const entries = Array.isArray(all) ? environmentEntries(all.filter((one) => typeof one === "string")) : Object.entries(fieldsOf(all));
      for (const [name, value] of entries) if (["string", "number"].includes(typeof value)) yield { name, value: String(value) };
    }
  }
  for (const [name, secret] of Object.entries(fieldsOf(compose.secrets))) {
    const { content } = fieldsOf(secret);
    if (typeof content === "string") yield { name, value: content, origin: "secret" };
  }
}

function* valuesOf(service: Service, compose: Record<string, unknown>, originOf: OriginOf): Generator<Variable> {
  const record = storedRecord(service) as ReturnType<typeof storedRecord> & { mounts?: { mountPath?: string | null; content?: string | null }[]; command?: string | null };
  const { project, environment, own, buildSecrets } = storedEntries(record, (text) => parseEnvironment(text).variables);
  for (const [place, entries] of [[service.projectId, project], [service.environmentId, environment], [service.id, own]] as const) {
    for (const [name, value] of entries) yield { name, value, origin: originOf(place, name) };
  }
  for (const [name, value] of buildSecrets) yield { name, value, origin: "secret" };
  yield* secretFields(record);
  yield* inlineVariables(compose);
  // What is covered in the owner's own view of a log is covered here, too.
  for (const value of serviceLogSecrets(service)) yield { name: "", value, origin: "secret" };
  const files = (record.mounts ?? []).filter(({ mountPath }) => !mountPath?.startsWith(PAGES)).map(({ content }) => content);
  for (const text of [record.command, service.kind === "compose" ? service.composeFile : null, ...files]) if (text) yield* secretsIn(text);
}

/** Names that Switchyard tells every AI. A password that is such a word is only covered where it is said to be one. */
function* namesOf(service: Service, compose: Record<string, unknown>): Generator<string | null | undefined> {
  for (const name of [service.name, service.appName, service.projectName, service.environmentName]) yield* [name, ...name?.split(/[^\p{L}\p{N}]+/u) ?? []];
  for (const domain of service.kind === "database" ? [] : service.domains ?? []) yield* [domain.host, `http://${domain.host}`, `https://${domain.host}`, appUrl(domain)];
  yield service.dockerImage;
  if (service.kind === "application") yield* [service.repository, service.branch];
  yield* Object.keys(fieldsOf(compose.services));
}

/** What containers were started with. The program whose words are read may be older than the app's settings. Only in memory. */
const containers = ((globalThis as unknown as { __switchyardStartedWith?: Map<string, { place: string; env: readonly string[] }> }).__switchyardStartedWith ??= new Map());
const KEPT = 50;
export const containersKnown = (): string => [...containers].map(([id, { place }]) => id + place).join();

/** Before the words of a container go to an AI. `place`: the id of its app. */
export async function learnContainer(id: string | null | undefined, place: string): Promise<void> {
  const details = id ? await within(docker.getContainer(id).inspect()).catch(() => null) : null;
  if (details) rememberContainer(details.Id, place, details.Config.Env);
}

export function rememberContainer(id: string, place: string, env: readonly string[] | null): void {
  containers.delete(id);
  containers.set(id, { place, env: env ?? [] });
  if (containers.size > KEPT) containers.delete(containers.keys().next().value!);
}

export function whatIsKnown(services: readonly Service[], originOf: OriginOf): { variables: Variable[]; told: Set<string> } {
  const variables: Variable[] = [], told = new Set<string>();
  for (const service of services) {
    const compose = composeOf(service);
    for (const variable of valuesOf(service, compose, originOf)) variables.push(variable);
    for (const name of namesOf(service, compose)) if (name && name.length > 2) told.add(name.toLowerCase());
  }
  for (const { place, env } of containers.values()) for (const [name, value] of environmentEntries(env)) variables.push({ name, value, origin: originOf(place, name) });
  return { variables, told };
}
