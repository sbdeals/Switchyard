import { PlanBuilder, positive } from "./import-mapping";
import { fields, invalid, isObject, list, type Fields } from "./import-source";
import type { ServiceMapping } from "./import-types";

// Bindings are display input only. Never resolve an address or retain a host port.
function checkHost(host: unknown) {
  if (typeof host !== "string") invalid();
  if (host === "::" || host === "::1") return;
  const octets = host.split(".");
  if (octets.length !== 4 || octets.some((part) => !/^(?:0|[1-9]\d{0,2})$/.test(part) || +part > 255)) invalid();
}

function targetPort(value: unknown): unknown {
  if (typeof value === "number") return value;
  if (isObject(value)) {
    if (value.published != null) positive(value.published, 65535);
    if (value.host_ip != null) checkHost(value.host_ip);
    if (value.protocol != null && value.protocol !== "tcp" && value.protocol !== "udp") invalid();
    return value.target;
  }
  if (typeof value !== "string") invalid();
  const match = /^(?:(?:([\d.]+|\[::1?\]):)?(\d{1,5}):)?(\d{1,5})(?:\/(?:tcp|udp))?$/.exec(value);
  if (!match) invalid();
  if (match[1]) checkHost(match[1].replace(/[\[\]]/g, ""));
  if (match[2]) positive(match[2], 65535);
  return match[3];
}

function mount(plan: PlanBuilder, service: string, item: unknown) {
  if (typeof item === "string") {
    // Only retain the container target. Splitting from the right handles drive
    // letters and host defaults such as ${DATA:-./data} without interpolation.
    const spec = item.replace(/:(?:ro|rw|z|Z|nocopy|cached|delegated|consistent)(?:,(?:ro|rw|z|Z|nocopy|cached|delegated|consistent))*$/, "");
    const boundary = spec.lastIndexOf(":");
    if (boundary < 0) return plan.volume(service, "anonymous", spec);
    const source = spec.slice(0, boundary);
    const target = spec.slice(boundary + 1);
    if (!source) invalid();
    if (/^(?:[./~\\$]|[A-Za-z]:[\\/])/.test(source)) return plan.volume(service, "bind", target);
    return plan.volume(service, "named", target, source);
  }
  const spec = fields(item);
  if (typeof spec.target !== "string") invalid();
  if (spec.type === "bind" && typeof spec.source === "string" && spec.source) {
    plan.volume(service, "bind", spec.target);
  } else if (spec.type === "volume") {
    plan.volume(service, spec.source ? "named" : "anonymous", spec.target, spec.source);
  } else if (spec.type === "tmpfs") {
    plan.warn("Recreate tmpfs mounts separately. Their data is transient.");
  } else invalid();
}

function healthPath(plan: PlanBuilder, probe: unknown): string | null {
  if (probe == null || fields(probe).disable === true) return null;
  const test = fields(probe).test;
  const command = Array.isArray(test) && test.every((item) => typeof item === "string") ? test.join(" ") : test;
  if (typeof command === "string") {
    const path = /(?:^|\s)https?:\/\/(?:localhost|127\.0\.0\.1)(?::(\d{1,5}))?(\/[\w./-]*)(?:\s|$)/.exec(command);
    if (path?.[2]) {
      if (path[1]) positive(path[1], 65535);
      return path[2];
    }
  }
  plan.warn("Replace command-based health checks with readiness probes and verify their timeouts.");
  return null;
}

function roleFor(name: string, service: Fields): ServiceMapping["role"] {
  const image = typeof service.image === "string" ? service.image : "";
  if (/^(db|database|postgres|redis|mysql)$/i.test(name) ||
      /(?:^|\/)(?:postgres|redis|mariadb|mongo|mysql|valkey)(?:[:@]|$)/i.test(image)) return "database";
  if (/worker|queue|consumer/i.test(name)) return "worker";
  if (/cron|scheduler/i.test(name)) return "cron";
  return service.ports || /^(web|app|api|frontend)$/i.test(name) ? "web" : "private";
}

export function compose(plan: PlanBuilder, root: Fields) {
  if (root.include) plan.warn("Import included Compose files separately. No external files were read.");
  for (const [name, item] of Object.entries(fields(root.services))) {
    const service = fields(item);
    if (typeof service.image !== "string" && typeof service.build !== "string" && !isObject(service.build)) invalid();
    const build = isObject(service.build) ? service.build : {};
    const deploy = service.deploy === undefined ? {} : fields(service.deploy);
    const mapped = plan.service({
      name, role: roleFor(name, service),
      builder: service.build ? "dockerfile" : "image", dockerfile: build.dockerfile,
      start: service.command, replicas: deploy.replicas ?? service.scale,
      health: healthPath(plan, service.healthcheck),
      ports: [...list(service.ports), ...list(service.expose)].map(targetPort),
    });
    plan.environment(mapped, service.environment);
    plan.environment(mapped, build.args);
    for (const item of list(service.volumes)) mount(plan, name, item);
    if (service.env_file || service.secrets || service.configs || service.extends) {
      plan.warn("Review external files, extensions and secrets privately. Their contents were not imported.");
    }
    if (service.entrypoint || build.dockerfile_inline || build.args) {
      plan.warn("Review entrypoints, inline Dockerfiles and build arguments separately from runtime settings.");
    }
    if (service.ports) plan.warn("Review published ports and protocols. Only container port numbers are mapped.");
    if (service.depends_on) plan.warn("Recreate dependency order using readiness checks and application retries.");
  }
}
