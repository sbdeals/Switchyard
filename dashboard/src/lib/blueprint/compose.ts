import { dump, JSON_SCHEMA, load } from "js-yaml";
import { invalid, isRecord } from "./schema.ts";
import type { BlueprintService } from "./types.ts";

export function healthCommand(check: NonNullable<BlueprintService["healthCheck"]>) {
  // The schema limits path characters and accepts only numeric ports.
  const url = `http://127.0.0.1:${check.port}${check.path}`;
  return ["CMD-SHELL", `curl -fsS '${url}' >/dev/null || wget -qO- '${url}' >/dev/null`];
}

// Compose owns its own mounts and health checks. Show the exact file that
// will be submitted and never silently choose a container in a larger stack.
export function planSource(service: BlueprintService, path: string) {
  const { source, volumes, healthCheck, domains } = service;
  if (source.type !== "compose" || !(healthCheck || volumes?.length || domains?.length)) return { source };
  // Already checked for aliases, size and a services mapping by the schema.
  const doc = load(source.yaml, { schema: JSON_SCHEMA }) as { services: Record<string, Record<string, unknown>>; volumes?: unknown };
  const names = Object.keys(doc.services);
  const serviceName = names[0]!;
  if (names.length !== 1 || !/^[\w.-]+$/.test(serviceName)) {
    invalid(path + ".source", "Use a single Compose service for blueprint domains, health checks and volumes.");
  }
  const container = doc.services[serviceName]!;
  if (healthCheck) {
    if ("healthcheck" in container) invalid(path + ".healthCheck", "A Compose health check is already defined.");
    container.healthcheck = {
      test: healthCommand(healthCheck), interval: `${healthCheck.intervalSeconds}s`,
      timeout: "5s", start_period: "60s", retries: 3,
    };
  }
  if (volumes?.length) {
    if ("volumes" in container) invalid(path + ".volumes", "Define mounts either in the blueprint or in Compose.");
    const declared = doc.volumes ?? {};
    if (!isRecord(declared)) invalid(path + ".source", "Expected a Compose volumes mapping.");
    container.volumes = volumes.map(({ name, mountPath }) => {
      const key = `blueprint-${name}`;
      if (Object.hasOwn(declared, key)) invalid(path + ".volumes", "Duplicate volume name.");
      declared[key] = {};
      return `${key}:${mountPath}`;
    });
    doc.volumes = declared;
  }
  const yaml = healthCheck || volumes?.length ? dump(doc, { noRefs: true, lineWidth: -1 }) : source.yaml;
  return { source: { ...source, yaml }, serviceName };
}
