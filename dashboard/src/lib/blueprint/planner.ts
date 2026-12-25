import { ENGINE_META } from "../engines.ts";
import { planSource } from "./compose.ts";
import { checkEnvironments } from "./environment.ts";
import { databaseCredentials, databaseFields, graph, token, type ResourceNode } from "./graph.ts";
import { invalid, isRecord, parseBlueprint, validHost, validInput } from "./schema.ts";
import type { Blueprint, BlueprintPlan, BlueprintStep, PlannedResource } from "./types.ts";

const secretKey = /password|passwd|secret|token|private[_-]?key|api[_-]?key|encryption[_-]?key|credentials|authorization/i;

function inputsFor(blueprint: Blueprint, supplied: unknown) {
  if (!isRecord(supplied)) invalid("inputs", "Expected an object of input values.");
  const values = new Map<string, string>();
  const missingInputs: string[] = [];
  for (const [index, input] of blueprint.inputs.entries()) {
    const { key, type } = input;
    const path = `inputs.${index}`;
    if (values.has(key)) invalid(path + ".key", "Duplicate input key.");
    if (input.default !== undefined && (type === "secret" || !validInput(type, input.default))) {
      invalid(path + ".default", type === "secret" ? "Secret inputs cannot have defaults." : `Expected ${type}.`);
    }
    const raw = Object.hasOwn(supplied, key) ? supplied[key] : input.default;
    const blank = raw === undefined || (typeof raw === "string" && !raw.trim());
    if (blank && input.required) missingInputs.push(key);
    if (!blank && !validInput(type, raw)) invalid(`inputs.${key}`, `Enter a valid ${type} value without references or line breaks.`);
    values.set(key, blank ? "" : String(raw));
  }
  if (Object.keys(supplied).some((key) => !values.has(key))) invalid("inputs", "Unknown input key.");
  return { values, missingInputs };
}

function stepsFor(resources: PlannedResource[], order: string[], nodes: Map<string, ResourceNode>) {
  const steps: BlueprintStep[] = [];
  for (const r of resources) steps.push({ action: "create", resourceId: r.id, label: `Create ${r.name}` });
  for (const r of resources) {
    if (r.source || r.notes) steps.push({ action: "configure", resourceId: r.id, label: `Configure ${r.name}` });
    if (r.kind !== "compose") r.volumes?.forEach((v, index) => steps.push({
      action: "volume", resourceId: r.id, index, label: `Mount ${v.name} on ${r.name}`,
    }));
  }
  for (const id of order) {
    const { env, resource, exports } = nodes.get(id)!;
    if (Object.keys(env).length || exports.size) steps.push({ action: "env", resourceId: id, label: `Wire variables for ${resource.name}` });
  }
  for (const r of resources) r.domains.forEach((domain, index) => steps.push({
    action: "domain", resourceId: r.id, index, label: `Route ${domain.host} to ${r.name}`,
  }));
  steps.push({ action: "layout", label: "Map canvas positions" });
  return steps;
}

/** Internal execution data includes supplied inputs. Only expose the plan and template. */
export function compileBlueprint(raw: unknown, supplied: unknown = {}) {
  const blueprint = parseBlueprint(raw);
  const { values, missingInputs } = inputsFor(blueprint, supplied);
  const { nodes, connections, inputs, order, positions } = graph(blueprint);
  if (!missingInputs.length) checkEnvironments({ nodes, values }, order);
  const generatedSecrets: BlueprintPlan["generatedSecrets"] = [];
  const warnings: string[] = [];
  const routes = new Set<string>();
  const resources: PlannedResource[] = [];
  const sensitive = new Set<string>();
  for (const id of order) {
    const { resource, path, env, exports } = nodes.get(id)!;
    const vars: PlannedResource["env"] = [];
    for (const [key, template] of Object.entries(env)) {
      let secret = secretKey.test(key);
      const value = template.replace(token, (reference, expression: string) => {
        if (expression.startsWith("secret:")) {
          secret = true;
          const bytes = Number(expression.slice(7));
          const preview = `<generated-secret:${bytes}>`;
          generatedSecrets.push({ resourceId: id, key, bytes, preview });
          return preview;
        }
        const [target, field] = expression.split(".") as [string, string];
        if (target !== "input") {
          if (sensitive.has(expression) || secretKey.test(field) ||
              field.endsWith("_URL") && "kind" in nodes.get(target)!.resource) secret = true;
          return reference;
        }
        if (inputs.get(field)!.type === "secret" || secretKey.test(field)) {
          secret = true;
          return "<secret>";
        }
        return missingInputs.includes(field) ? `<missing:${field}>` : values.get(field)!;
      });
      if (/:\/\/[^/\s]+@|[?&](?:key|token|signature|access_token|password)=/i.test(value)) secret = true;
      if (secret) sensitive.add(`${id}.${key}`);
      const mask = secret && !/^<generated-secret:\d+>$/.test(value) && !/^\$\{\{[^{}]+\}\}$/.test(value);
      vars.push({ key, value: mask ? "<secret>" : value, secret });
    }
    for (const [key, name] of exports) vars.push({ key: name, value: `<internal:${key}>`, secret: false });
    const base = { id, name: resource.name, notes: resource.notes, position: positions[id]!, env: vars };
    if ("kind" in resource) {
      const { kind } = resource;
      const meta = ENGINE_META[kind];
      const dockerImage = resource.dockerImage ?? `${meta.image}:${meta.versions[0]}`;
      for (const key of databaseCredentials(kind)) {
        generatedSecrets.push({ resourceId: id, key, bytes: 32, preview: "<generated-secret:32>" });
      }
      resources.push({ ...base, ...databaseFields(resource), kind, port: meta.defaultPort, dockerImage, domains: [] });
      continue;
    }
    const domains = (resource.domains ?? []).map((domain, index) => {
      const location = `${path}.domains.${index}.host`;
      let pending = false;
      const host = domain.host.replace(token, (ref, expr: string) => {
        const input = expr.startsWith("input.") && inputs.get(expr.slice(6));
        if (!input || input.type !== "domain") invalid(location, "Expected a domain input reference.");
        if (missingInputs.includes(input.key)) pending = true;
        return values.get(input.key) || ref;
      });
      if (!validHost(pending ? host.replace(token, "example.com") : host)) invalid(location, "Expected a hostname without scheme or port.");
      const route = host.toLowerCase() + (domain.path ?? "/");
      if (routes.has(route)) invalid(location, "Duplicate domain and path.");
      routes.add(route);
      return { host, path: domain.path ?? "/", https: domain.https ?? true, port: domain.port ?? resource.port ?? 80 };
    });
    const check = resource.healthCheck;
    const healthCheck = check && {
      path: check.path ?? "/", port: check.port ?? resource.port ?? 80, intervalSeconds: check.intervalSeconds ?? 30,
    };
    if (resource.source.type === "compose") warnings.push(`Review the full Compose file for ${id}, including its commands, networks and mounts.`);
    resources.push({
      ...base, kind: resource.source.type === "compose" ? "compose" : "application",
      ...planSource({ ...resource, healthCheck }, path),
      port: resource.port, role: resource.role, volumes: resource.volumes, domains, healthCheck,
    });
  }
  resources.sort((a, b) => Number(!!a.source) - Number(!!b.source));
  if (routes.size) warnings.push("Domain routes may expose services publicly. Check DNS and authentication before deploying.");
  const plan: BlueprintPlan = {
    resources, generatedSecrets, connections, positions, steps: stepsFor(resources, order, nodes),
    missingInputs, readyToDeploy: !missingInputs.length, warnings, postDeployNotes: blueprint.postDeployNotes,
  };
  return { blueprint, plan, values, nodes, order };
}

export function planBlueprint(raw: unknown, inputs?: unknown): BlueprintPlan {
  return compileBlueprint(raw, inputs).plan;
}
