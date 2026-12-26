import { urlLogSecrets } from "../log-secret-policy";
import { fields, invalid, isObject, type Fields } from "./import-source";
import type { EnvironmentShape, MigrationPlan, Provider, ServiceMapping, VolumeMapping } from "./import-types";

const credential = /(?:^|[._-])(?:(?:AKIA|ASIA)[A-Z0-9]{16}|gh[pousr]_|github_pat_|sk[-_]|pk_live_|xox[baprs]-|eyJ|npm_|glpat-|tskey-|sb_secret_)/;
const sensitive = /(?:secret|token|pass(?:word|wd|phrase)?|key|auth|credential|cookie|session|salt|dsn|connection|url|uri|cert|pem)/i;

export function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}$/.test(value) ||
      value.includes("..") || credential.test(value) || ["__proto__", "prototype", "constructor"].includes(value)) invalid();
  return value;
}

function variableName(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(value) ||
      credential.test(value) || ["__proto__", "prototype", "constructor"].includes(value)) invalid();
  return value;
}

export function positive(value: unknown, max: number): number {
  const n = typeof value === "string" && /^\d{1,6}$/.test(value) ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 1 && n <= max ? n : invalid();
}

export function path(value: unknown, absolute = true): string {
  if (typeof value !== "string" || value.length > 200) invalid();
  const normalized = absolute ? value : value.replace(/^\.\//, "");
  if (normalized.startsWith("/") !== absolute || normalized.includes("//")) invalid();
  const segments = (absolute ? normalized.slice(1) : normalized).replace(/\/$/, "").split("/");
  if (normalized !== "/") segments.forEach(identifier);
  return normalized;
}

// Only recognize complete, argument-free recipes. Even a valid command may
// contain literal credentials, so arbitrary tails cannot be preserved safely.
const recipes = [
  /^(?:npm|pnpm|yarn|bun) (?:run )?(?:start|build|worker|migrate|dev|serve|cron|ci|install)(?::(?:prod|production))?$/,
  /^(?:node|bun) (?:\.\/)?(?:src\/|dist\/|build\/)?(?:index|app|main|server|api|web|worker|digest|jobs?|cron|migrate)\.[cm]?[jt]s$/,
  /^python3? (?:app|main|worker|server|manage)\.py$/,
  /^(?:gunicorn|uvicorn) (?:app|main|server):(?:app|application)$/,
  /^(?:next (?:start|build)|bundle exec (?:sidekiq|puma)|go build|cargo build)$/,
];

function referenceFrom(value: unknown, provider: Provider): { reference: string | null; required: boolean } {
  if (typeof value === "string") {
    const railway = /^\$\{\{\s*([\w-]+)\.([\w]+)\s*\}\}$/.exec(value);
    if (railway && provider === "railway") {
      return { reference: identifier(railway[1]) + "." + variableName(railway[2]), required: true };
    }
    if (provider === "vercel" && /^@[\w.-]{1,63}$/.test(value)) {
      return { reference: "@" + identifier(value.slice(1)), required: true };
    }
    const expression = /^\$\{([A-Za-z_]\w*)(?:(:?[?+-])[^{}]*)?\}$/.exec(value) ?? /^\$([A-Za-z_]\w*)$/.exec(value);
    if (provider === "compose" && expression) {
      return { reference: variableName(expression[1]), required: !expression[2] || expression[2].endsWith("?") };
    }
  }
  return { reference: null, required: true };
}

// Source providers use five numeric fields, unlike Dokploy's extended macros,
// named days and optional seconds field. Do not import unsupported expressions.
function numericCron(value: unknown): string {
  if (typeof value !== "string" || value.length > 100) invalid();
  const fields = value.trim().split(/\s+/);
  const bounds = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const;
  if (fields.length !== bounds.length) invalid();
  for (const [index, [min, max]] of bounds.entries()) {
    for (const item of (fields[index] ?? "").split(",")) {
      const match = /^(\*|\d{1,2})(?:-(\d{1,2}))?(?:\/(\d{1,2}))?$/.exec(item);
      if (!match || (match[1] === "*" && match[2] !== undefined)) invalid();
      const start = match[1] === "*" ? min : Number(match[1]);
      const end = Number(match[2] ?? start);
      const step = Number(match[3] ?? 1);
      if (start < min || end > max || start > end || step < 1 || step > max - min + 1) invalid();
    }
  }
  return fields.join(" ");
}

interface ServiceInput {
  name: unknown;
  role: ServiceMapping["role"];
  builder: ServiceMapping["builder"];
  dockerfile?: unknown;
  start?: unknown;
  build?: unknown;
  health?: unknown;
  replicas?: unknown;
  schedule?: unknown;
  ports?: unknown[];
}

/** Collect only positively identified metadata, never copies of configuration records. */
export class PlanBuilder {
  private readonly warnings = new Set<string>();
  private readonly services: ServiceMapping[] = [];
  private readonly volumes: VolumeMapping[] = [];
  private readonly env = new Map<string, EnvironmentShape>();
  // Local to one import. Never expose credential candidates as object fields.
  readonly #credentials = new Set<string>();

  constructor(readonly provider: Provider) {}

  warn(message: string) {
    this.warnings.add(message);
  }

  private command(raw: unknown): string | null {
    if (raw == null) return null;
    if (Array.isArray(raw) && raw.every((item) => typeof item === "string")) raw = raw.join(" ");
    if (typeof raw === "string" && recipes.some((recipe) => recipe.test(raw.trim()))) return raw.trim();
    this.warn("Custom commands were withheld. Review build and start commands privately and move credentials to secrets.");
    return null;
  }

  service(input: ServiceInput): ServiceMapping {
    const name = identifier(input.name);
    if (this.services.length >= 100 || this.services.some((s) => s.name === name)) invalid();
    let healthcheck: string | null = null;
    if (input.health != null) {
      // Probe URLs sometimes contain tokens in path segments. Preserve only
      // conventional readiness paths, never a query, fragment or arbitrary slug.
      if (typeof input.health === "string" && /^\/(?:(?:(?:api|v\d{1,2}|actuator|internal)\/){0,3}(?:_?health(?:z|check)?|live(?:z|ness)?|ready|readyz|readiness|up|status|ping)\/?)?$/i.test(input.health)) {
        healthcheck = path(input.health);
      } else this.warn("Recreate custom health checks as credential-free readiness probes.");
    }
    const schedule = input.schedule == null ? null : numericCron(input.schedule);
    const service: ServiceMapping = {
      name, role: input.role, builder: input.builder, schedule, healthcheck,
      dockerfile: input.builder === "dockerfile" ? path(input.dockerfile ?? "Dockerfile", false) : null,
      startCommand: this.command(input.start),
      buildCommand: this.command(input.build),
      ports: [...new Set((input.ports ?? []).map((port) => positive(port, 65535)))],
      replicas: positive(input.replicas ?? 1, 1000),
    };
    this.services.push(service);
    return service;
  }

  volume(service: string, kind: VolumeMapping["kind"], mount?: unknown, name?: unknown, size?: unknown) {
    if (this.volumes.length >= 256) invalid();
    if (kind === "bind") this.warn("Replace host-mounted paths with managed volumes. Copy data and verify permissions manually.");
    this.volumes.push({
      service, kind,
      name: name == null || kind === "bind" ? null : identifier(name),
      mountPath: mount == null ? null : path(mount),
      sizeGB: size == null ? null : positive(size, 999999),
    });
  }

  private variable(service: ServiceMapping, key: unknown, value: unknown, options: Fields = {}) {
    if (value !== null && typeof value === "object") invalid();
    const name = variableName(key);
    const id = service.name + ":" + name;
    if (!this.env.has(id) && this.env.size >= 1024) invalid();
    const ref = referenceFrom(value, this.provider);
    if (options.fromDatabase || options.fromService) {
      if (this.provider !== "render" || (options.fromDatabase && options.fromService) || value != null) invalid();
      const source = fields(options.fromDatabase ?? options.fromService);
      ref.reference = identifier(source.name) + "." + variableName(source.property ?? source.envVarKey);
    }
    const secret = sensitive.test(name) || sensitive.test(ref.reference ?? "") ||
      Boolean(options.secret || options.fromDatabase || options.generateValue || options.sync === false) ||
      (typeof value === "string" && (credential.test(value) || value.includes("://") || value.length >= 24));
    if (secret && value != null) {
      const literal = ref.reference === null ? String(value).trim()
        : this.provider === "compose" ? /^\$\{\w+:?[-+]([^{}]+)\}$/.exec(String(value))?.[1] : undefined;
      if (literal) {
        if (literal.includes("://")) {
          for (const part of urlLogSecrets(literal)) this.#credentials.add(part);
        } else this.#credentials.add(literal);
      }
    }
    const previous = this.env.get(id);
    const required = options.required === false || options.optional === true ? false : ref.required;
    if (previous && previous.reference !== ref.reference) this.warn("Resolve conflicting variable declarations before deploying.");
    this.env.set(id, {
      service: service.name, name, secret: secret || !!previous?.secret,
      required: required || !!previous?.required, reference: ref.reference ?? previous?.reference ?? null,
    });
    if (name === "PORT" && value != null && !ref.reference) {
      const port = positive(value, 65535);
      if (!service.ports.includes(port)) service.ports.push(port);
    }
  }

  environment(service: ServiceMapping, raw: unknown) {
    if (raw == null) return;
    if (Array.isArray(raw)) {
      for (const entry of raw) {
        if (typeof entry === "string") {
          const split = entry.indexOf("=");
          this.variable(service, split < 0 ? entry : entry.slice(0, split), split < 0 ? null : entry.slice(split + 1));
        } else {
          if (this.provider !== "render" && this.provider !== "railway") invalid();
          const item = fields(entry);
          if (item.fromGroup) this.warn("Expand Render environment groups privately and re-enter their variables.");
          else this.variable(service, item.key ?? item.name, item.value, item);
        }
      }
    } else {
      for (const [name, value] of Object.entries(fields(raw))) {
        if (Array.isArray(value)) invalid();
        if (isObject(value)) {
          if (this.provider !== "railway") invalid();
          this.variable(service, name, value.value, value);
        } else this.variable(service, name, value);
      }
    }
  }

  finish(): MigrationPlan {
    if (!this.services.length) invalid();
    const environment = [...this.env.values()];
    if (this.#credentials.size) {
      // Check across the entire inventory after collecting all service inputs.
      // A credential can recur in a mount, Dockerfile, service or reference.
      const metadata = [
        ...this.services.flatMap((s) => [s.name, s.dockerfile, s.healthcheck]),
        ...this.volumes.flatMap((v) => [v.name, v.mountPath]),
        ...environment.flatMap((e) => [e.name, e.reference]),
      ].join("\n");
      const segments = new Set(metadata.split(/[\n/@._-]/));
      for (const literal of this.#credentials) {
        if (literal.length >= 6 ? metadata.includes(literal) : segments.has(literal)) invalid();
      }
      this.#credentials.clear();
    }
    return {
      version: 1, provider: this.provider, services: this.services,
      environment, volumes: this.volumes, warnings: [...this.warnings],
    };
  }
}
