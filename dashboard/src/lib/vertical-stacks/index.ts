import { dump } from "js-yaml";
import { parseImageReference } from "../image-ref";
import { definitions } from "./catalog";
import type { Definition, Service, StackBlueprint, StackCategory, VerticalStack } from "./types";
import { inboxWorkflow } from "./workflow";

export type { StackBlueprint, StackCategory, StackService, StackVariable, VerticalStack } from "./types";
export class StackValidationError extends Error {}

const slug = /^[a-z][a-z0-9-]{0,47}$/;
const variable = /^[A-Z][A-Z0-9_]{0,63}$/;
const volume = /^[a-z][a-z0-9-]*:(?:\/[a-zA-Z0-9._-]+)+(?:\:ro)?$/;

export function isPinnedImage(image: string): boolean {
  if (typeof image !== "string" || image !== image.trim()) return false;
  const ref = parseImageReference(image);
  if (!ref || ref.tag?.toLowerCase() === "latest") return false;
  if (ref.digest) return true;
  // Require a full release tag. Postgres publishes major.minor patch releases.
  return /^v?\d+\.\d+\.\d+$/.test(ref.tag ?? "") ||
    (ref.repository === "library/postgres" && /^\d+\.\d+-alpine$/.test(ref.tag ?? ""));
}

function freeze<T extends object>(object: T): T {
  for (const value of Object.values(object)) {
    if (value && typeof value === "object" && !Object.isFrozen(value)) freeze(value);
  }
  return Object.freeze(object);
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new StackValidationError("Invalid stack definition.");
}

/** Validate authored data at module load. Clients can select only frozen catalog IDs. */
function checkCatalog(stacks: Definition[]) {
  check(new Set(stacks.map(({ id }) => id)).size === stacks.length);
  for (const stack of stacks) {
    check(slug.test(stack.id) && stack.name && stack.summary && stack.privacy.egress);
    check(["Business", "Home", "Regulated"].includes(stack.category));
    check(stack.guide.length >= 4 && stack.guide.every(step => step.trim()));
    const names = new Set(stack.services.map(s => s.name));
    const fields = new Map(stack.env.map(field => [field.name, field]));
    check(names.size >= 2 && names.size === stack.services.length);
    check(fields.get("TZ")?.secret === false && fields.size === stack.env.length);
    for (const field of stack.env) {
      check(variable.test(field.name) && field.description && field.label);
      check(typeof field.required === "boolean" && typeof field.secret === "boolean");
      check(field.pattern.startsWith("^") && field.pattern.endsWith("$"));
      const pattern = new RegExp(field.pattern);
      check(field.secret ? field.default === undefined : field.default && pattern.test(field.default));
    }
    const used = new Set(["TZ"]);
    for (const service of stack.services) {
      check(slug.test(service.name) && service.description && isPinnedImage(service.image));
      check(service.port === undefined || (Number.isInteger(service.port) && service.port > 0 && service.port <= 65535));
      check(!service.dependsOn || service.dependsOn.every(other => names.has(other) && other !== service.name));
      check(!service.volumes || service.volumes.every(v => volume.test(v) && !/\/\.{1,2}(?:\/|:|$)/.test(v)));
      for (const [key, value] of Object.entries(service.environment ?? {})) {
        check(/^[A-Za-z_][A-Za-z0-9_]*$/.test(key));
        // Only public fields interpolate here. Private values must stay as
        // fail-closed Compose references, without fallback credentials.
        const literal = value.replace(/\$\{([A-Z0-9_]+)(:[^}]*)?\}/g, (_, name, suffix) => {
          const field = fields.get(name);
          check(field);
          check(suffix === (field.secret ? field.required ? `:?Set ${name}` : ":-" : undefined));
          used.add(name);
          return "";
        });
        check(!literal.includes("$"));
      }
    }
    check(used.size === fields.size);
    if (stack.id === "law-firm" || stack.hardLocalAiOnly) {
      check(stack.hardLocalAiOnly && stack.privacy.ai === "local" && stack.category === "Regulated");
      check(stack.services.every(s => !s.internet));
      check(stack.services.find(s => s.name === "ollama")?.environment?.OLLAMA_NO_CLOUD === "1");
      const review = stack.services.find(s => s.name === "review")?.environment;
      check(review?.OLLAMA_BASE_URL === "http://ollama:11434" && review.ENABLE_OPENAI_API === "false");
      check(review.OFFLINE_MODE === "true" && review.ENABLE_DIRECT_CONNECTIONS === "false"
        && review.ENABLE_WEB_SEARCH === "false" && review.ENABLE_PERSISTENT_CONFIG === "false");
      check(stack.env.every(field => field.secret || field.name === "TZ"));
    }
  }
}

checkCatalog(definitions);
freeze(definitions);
export const VERTICAL_STACKS: readonly VerticalStack[] = freeze(definitions.map(({
  id, name, category, summary, hardLocalAiOnly, privacy, env, guide, services,
}) => ({
  id, name, category, summary, hardLocalAiOnly, privacy, env, guide,
  services: services.map(({ name, image, description, port }) => ({ name, image, description, ...(port && { port }) })),
})));

export function getStack(id: string): VerticalStack | undefined {
  return VERTICAL_STACKS.find(stack => stack.id === id);
}

export function searchStacks(query = "", category?: StackCategory): VerticalStack[] {
  const text = query.trim().toLowerCase();
  return VERTICAL_STACKS.filter(stack =>
    (!category || stack.category === category) &&
    [stack.name, stack.summary, stack.id, ...stack.services.map(s => s.image)]
      .some(value => value.toLowerCase().includes(text)));
}

function publicSettings(stack: Definition, values: unknown): Record<string, string> {
  const invalid = new StackValidationError("Use only the listed public settings and check their format.");
  if (!values || typeof values !== "object" || Array.isArray(values) || Object.getPrototypeOf(values) !== Object.prototype) {
    throw invalid;
  }
  const fields = stack.env.filter(field => !field.secret);
  if (Object.keys(values).some(name => !fields.some(field => field.name === name))) throw invalid;
  const environment: Record<string, string> = {};
  for (const field of fields) {
    const supplied = Object.getOwnPropertyDescriptor(values, field.name);
    const value = supplied ? supplied.value : field.default;
    if (typeof value !== "string" || value.length > 128 || !new RegExp(field.pattern).test(value)) throw invalid;
    if (field.name === "TZ") {
      try {
        Intl.DateTimeFormat("en", { timeZone: value });
      } catch {
        throw invalid;
      }
    }
    environment[field.name] = value;
  }
  return environment;
}

function networks(stack: Definition) {
  const isolated = {
    internal: true,
    driver: "bridge",
    driver_opts: { "com.docker.network.bridge.gateway_mode_ipv4": "isolated" },
  };
  if (stack.hardLocalAiOnly) return { private: isolated, vault: isolated, inference: isolated };
  if (stack.id === "home-network") {
    return { edge: { enable_ipv6: true, ipam: { config: [{ subnet: "10.42.42.0/24" }, { subnet: "fdcc:ad94:bacf:61a3::/64" }] } } };
  }
  return {
    private: { internal: true },
    ...(stack.id === "git-ci" && { checks: isolated }),
    ...(stack.services.some(s => s.internet) && { edge: {} }),
  };
}

function connections(stack: Definition, service: Service) {
  // The ingress gateway joins only private. Only the review desk can
  // reach the unauthenticated model server, and only Archive sees the vault.
  if (stack.hardLocalAiOnly) {
    switch (service.name) {
      case "archive": return ["private", "vault"];
      case "db": case "redis": return ["vault"];
      case "review": return ["private", "inference"];
      case "ollama": return ["inference"];
      default: throw new StackValidationError("Unknown local service.");
    }
  }
  // Keep internet-facing status checks and untrusted CI jobs away from databases.
  switch (service.name) {
    case "git": return ["private", "checks"];
    case "runner": return ["checks"];
    case "filter": return { edge: { ipv4_address: "10.42.42.42" } };
    case "vpn": return { edge: { ipv4_address: "10.42.42.43", ipv6_address: "fdcc:ad94:bacf:61a3::2a" } };
    default: return service.internet ? ["edge"] : ["private"];
  }
}

/** Generate only from the trusted registry. No client paths, image names, URLs or Compose fragments. */
export function buildBlueprint(id: string, values: unknown = {}): StackBlueprint {
  const stack = definitions.find(stack => stack.id === id);
  if (!stack) throw new StackValidationError("Choose an available stack.");
  const environment = publicSettings(stack, values);
  const volumes = new Set<string>();
  const services = Object.fromEntries(stack.services.map(service => {
    const { name, image, healthcheck, dependsOn } = service;
    const settings = Object.fromEntries(Object.entries(service.environment ?? {}).map(([key, text]) =>
      [key, text.replace(/\$\{([A-Z0-9_]+)\}/g, (_, field) => environment[field])]));
    for (const path of service.volumes ?? []) volumes.add(path.split(":")[0]);
    const port = name === "vpn" ? Number(environment.VPN_PORT) : service.port;
    return [name, {
      image, restart: "unless-stopped", networks: connections(stack, service),
      environment: { TZ: environment.TZ, ...settings },
      logging: { driver: "local", options: { "max-size": "10m", "max-file": "3" } },
      security_opt: ["no-new-privileges:true"],
      ...(service.volumes && { volumes: service.volumes }),
      ...(port && { expose: [String(port)] }),
      ...(healthcheck && { healthcheck: { test: healthcheck, interval: "10s", timeout: "5s", retries: 10 } }),
      ...(dependsOn && { depends_on: Object.fromEntries(dependsOn.map(dependency => [
        dependency, { condition: stack.services.find(s => s.name === dependency)?.healthcheck ? "service_healthy" : "service_started" },
      ])) }),
      ...(name === "database" && { shm_size: "128mb" }),
      ...(name === "runner" && { profiles: ["ci"] }),
      ...(name === "vpn" && {
        ports: ["51820:51820/udp"], cap_add: ["NET_ADMIN"],
        sysctls: {
          "net.ipv4.ip_forward": "1", "net.ipv4.conf.all.src_valid_mark": "1",
          "net.ipv6.conf.all.disable_ipv6": "0", "net.ipv6.conf.all.forwarding": "1", "net.ipv6.conf.default.forwarding": "1",
        },
      }),
    }];
  }));
  const compose = dump({
    services, networks: networks(stack), volumes: Object.fromEntries([...volumes].map(volume => [volume, {}])),
  }, { noRefs: true, lineWidth: -1 });
  const workflow = inboxWorkflow(stack);
  return { compose, environment, ...(workflow && { workflow }) };
}
